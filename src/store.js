// Event store on SQLite (node:sqlite, built into Node 22.13+).
// Events are append-only and deduplicated on event_id. State is derived from
// them on read (see projection.js), so late or out-of-order delivery can never
// leave stored state inconsistent.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function openStore(path) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS events (
      seq         INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id    TEXT    NOT NULL UNIQUE,
      run_id      TEXT    NOT NULL,
      type        TEXT    NOT NULL,
      occurred_at INTEGER NOT NULL,
      call_id     TEXT,
      agent_id    TEXT,
      data        TEXT    NOT NULL,
      received_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS events_by_run ON events (run_id, occurred_at, seq);
    CREATE INDEX IF NOT EXISTS events_by_call ON events (run_id, call_id, type);
    -- Signed events of types we do not handle yet. Never read for stats; kept so
    -- they can be replayed once support is added. NULL event_ids never collide.
    CREATE TABLE IF NOT EXISTS unrecognized_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      event_id    TEXT UNIQUE,
      run_id      TEXT,
      type        TEXT NOT NULL,
      body        TEXT NOT NULL,
      received_at INTEGER NOT NULL
    );
  `);

  const insert = db.prepare(`
    INSERT INTO events (event_id, run_id, type, occurred_at, call_id, agent_id, data, received_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (event_id) DO NOTHING`);
  const byRun = db.prepare(`
    SELECT type, occurred_at, call_id, agent_id, data FROM events
    WHERE run_id = ? ORDER BY occurred_at, seq`);
  const insertUnrecognized = db.prepare(`
    INSERT INTO unrecognized_events (event_id, run_id, type, body, received_at)
    VALUES (?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING`);
  const sameMilestone = db.prepare(`
    SELECT event_id, occurred_at, agent_id, data FROM events
    WHERE run_id = ? AND call_id = ? AND type = ? AND event_id <> ?`);
  const runs = db.prepare(`
    SELECT run_id, COUNT(*) AS events, MIN(received_at) AS first_received, MAX(received_at) AS last_received
    FROM events GROUP BY run_id ORDER BY last_received DESC, run_id LIMIT ?`);

  return {
    /** @returns {boolean} true if stored, false if this event_id was already stored */
    add(e) {
      const r = insert.run(e.event_id, e.run_id, e.type, e.occurred_at, e.call_id, e.agent_id, JSON.stringify(e.data), Date.now());
      return r.changes === 1;
    },
    addUnrecognized(meta, rawBody) {
      insertUnrecognized.run(meta.event_id, meta.run_id, meta.type, rawBody, Date.now());
    },
    /** Other stored events for the same call and type, under a different event_id. */
    otherMilestones(e) {
      return sameMilestone.all(e.run_id, e.call_id, e.type, e.event_id).map((r) => ({ ...r, data: JSON.parse(r.data) }));
    },
    eventsForRun(runId) {
      return byRun.all(runId).map((r) => ({ ...r, data: JSON.parse(r.data) }));
    },
    listRuns(limit = 50) {
      return runs.all(limit).map((r) => ({
        run_id: r.run_id,
        events: r.events,
        first_received: new Date(r.first_received).toISOString(),
        last_received: new Date(r.last_received).toISOString(),
      }));
    },
    ping() {
      db.prepare('SELECT 1').get();
    },
    close() {
      db.close();
    },
  };
}
