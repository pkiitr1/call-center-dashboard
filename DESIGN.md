# Design

## High level

```
 vendor (simulator)                         supervisor browser
        |  POST /webhooks/calls                    ^   EventSource /api/stream?run_id=
        v                                          |   (full snapshot on every connect,
 +-------------------- Node HTTP service ----------+--- then pushes after each change)
 |  verify HMAC -> parse + validate -> INSERT ... ON CONFLICT(event_id) DO NOTHING
 |                                         |
 |                                         v
 |                               SQLite: events (append-only)
 |                                         |
 |  GET /api/stats, /api/snapshot  <- project(events of run) -> stats / calls / agents
 +--------------------------------------------------------------------------------
```

It is a single Node process with no dependencies. `validate.js` checks the signature and the payload, `store.js` is the SQLite event log, `projection.js` turns events into state, `app.js` holds the HTTP routes and the live stream, and `public/index.html` is the dashboard.

## Low level

**Data model.** There is one table, `events(seq, event_id UNIQUE, run_id, type, occurred_at ms, call_id, agent_id, data JSON, received_at)`, indexed on `(run_id, occurred_at, seq)`. Nothing else is stored. Calls, agents and stats are derived from it.

**Ingest order.** The service checks the HMAC on the raw bytes first and nothing is parsed before it passes. Then it parses the JSON, validates the envelope, and validates the fields each type requires per the contract. Requests are rejected as follows:

- a bad or missing signature gets `401`
- an invalid body gets `400`
- an unknown `type` gets `202`. Its raw body is kept in `unrecognized_events`, which never feeds stats, so it can be replayed once support is added
- an event that is already stored gets `200 {"status":"duplicate"}`

A `400` names the field, and for an enum the value received and the values allowed (`data.status "napping" is not one of: available, on_call, break, offline`). That way a vendor adding a new value can see why it was refused without reading the code.

The service answers only after the insert is committed, so a `2xx` means the event is durable.

**Call state.** State comes from a fold over the run's events, sorted by `occurred_at` with arrival order breaking ties. Each fact uses a rule that does not depend on delivery order:

- the queued, ringing, answered and ended milestones of a call: the earliest one wins
- an agent's status: the `agent.status_changed` with the latest `occurred_at` wins

The state a call is in follows from which of its milestones exist:

- ended and answered: completed
- ended and not answered: abandoned
- answered and not ended: in progress
- otherwise: ringing or waiting

Both rules use vendor time, never arrival order. They differ because a call milestone happens once, while an agent's status changes over time and the contract defines the current one as the latest. When two different events claim the same milestone and disagree (for example two `call.answered` events with different agents), the earliest still wins, but ingest logs an `event.conflict` warning naming both event ids. A conflict is never resolved silently, and every raw event is kept for audit. `call.ringing` is left out of this check, because a call can ring several agents.

So a `call.ringing` that arrives after `call.ended` cannot reopen a call. Neither can `call.answered` arriving before `call.queued`. A call whose `call.queued` never arrived still counts, but has no wait time.

**Duplicates and ordering.** Duplicates are stopped at the database by the unique `event_id`. Ordering is never trusted: the fold re-sorts by vendor time on every read, so a late event simply lands in its right place. "Now", for wait times, is the largest `occurred_at` in the run.

**Live updates.** The browser opens an `EventSource` for one run. After each stored event the server debounces for 150 ms, then pushes a full snapshot to that run's subscribers. Every connect, including the browser's automatic reconnect, starts with a full snapshot, so the dashboard recovers from a lost connection with no replay logic. The run selector follows the latest run by default and can pin any run, including through `?run=` in the URL. The dashboard also shows an alert when SLA drops below 80% after at least 5 offered calls.

## Trade-offs

1. **Recompute on read instead of keeping mutable state.** Every stats request and push folds the whole run. Correctness is easy to reason about, because there is no state to corrupt with out-of-order or duplicate events. The cost is O(events in the run) per read, which is fine for runs of hundreds of events. At scale I would keep a per-call and per-agent projection table, updated in the same transaction with the same merge rules (`MIN` for milestones, a compare on `occurred_at` for agent status). The rules are commutative, so the incremental version stays order-independent.
2. **SQLite and a single process instead of a hosted database and a queue.** There is no account to create, it runs locally exactly as in production, and the write is synchronous before the `2xx`. The cost: one instance only, and on Render's free tier the file is lost when the instance restarts. Persistence across redeploys needs a disk or a hosted Postgres.
3. **Full snapshots over SSE instead of deltas over WebSocket.** Snapshots are small (tens of rows), SSE reconnects by itself, and sending full state makes reconnecting correct by construction. Deltas would cut bandwidth for large runs, but would need sequence numbers and gap recovery.

Two smaller choices:

- **Strict validation.** Every field the contract lists for a type is required, and an unknown `reason` or `status` is a `400`. A vendor that adds new statuses would see rejections until we add them. I would rather fail loudly than miscount.
- **Pushes are debounced per run** to bound work during bursts.

## Scaling toward 10,000 accounts at 5,000 events per second (sketch)

- Put an ingest tier behind a load balancer. It verifies the signature, validates, and appends to a partitioned log (Kafka or Kinesis), keyed by `account/run_id`, before answering `2xx`.
- Consumers keep the per-call and per-agent projections described above in Postgres. Upserts are keyed by `(run_id, call_id)` and partitioned by account. A dedupe table on `event_id` with a TTL absorbs duplicates.
- Stats come from the projection tables in O(1) per run, cached in Redis.
- Dashboards subscribe through a fan-out layer, such as Redis pub/sub or a managed push service, so web nodes stay stateless.
- Per-account secrets (rotated, with two allowed at once), per-account rate limits, and tenant id in every key.

## Cut, known issues, and next steps

**Cut:**

- auth on the dashboard and the read APIs (anyone with the URL can read)
- per-account secrets
- the AI feature
- CI configuration
- data retention

**Known issues:**

- On free hosting a cold start may outlast the simulator's retries (about 15 s), and the database resets on restart.
- Snapshots recompute the run on every push. This is fine for the simulator, but slow for very long runs.
- Waited times only advance when a new event arrives, since they run on the vendor clock by design.
- There is no replay protection beyond `event_id` dedupe: no timestamp window on signatures.

**With two more days:**

- incremental projections
- a Postgres option behind the same store interface
- CI running `npm test`
- error tracking
- dashboard auth
- signature timestamps
- a load test
- a run history view with charts
