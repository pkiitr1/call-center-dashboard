// HTTP layer: routes, body handling, live updates over Server-Sent Events.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { verifySignature, parseEvent } from './validate.js';
import { snapshot, project, computeStats } from './projection.js';

const MAX_BODY_BYTES = 1024 * 1024;
const PUSH_DEBOUNCE_MS = 150;
const HEARTBEAT_MS = 15_000;
const INDEX_HTML = fileURLToPath(new URL('../public/index.html', import.meta.url));

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(payload);
}

export function createApp({ store, secret, log = () => {} }) {
  if (!secret) throw new Error('A webhook secret is required');

  // run_id -> Set of SSE responses watching that run; '' = watching the run list only
  const subscribers = new Map();
  const pending = new Map(); // run_id -> debounce timer
  const knownRuns = new Set(store.listRuns(1000).map((r) => r.run_id));

  const sse = (res, event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const everyone = () => [...subscribers.values()].flatMap((s) => [...s]);

  function schedulePush(runId) {
    if (!subscribers.get(runId)?.size || pending.has(runId)) return;
    pending.set(
      runId,
      setTimeout(() => {
        pending.delete(runId);
        const subs = subscribers.get(runId);
        if (!subs?.size) return;
        const snap = snapshot(runId, store.eventsForRun(runId));
        for (const res of subs) sse(res, 'snapshot', snap);
      }, PUSH_DEBOUNCE_MS),
    );
  }

  // A call is queued, answered and ended once. If two different events claim
  // the same milestone and disagree, the earliest still wins (projection.js),
  // but we say so in the logs instead of resolving it silently.
  // call.ringing is left out: a call can legitimately ring more than one agent.
  const MILESTONES = new Set(['call.queued', 'call.answered', 'call.ended']);
  const differs = (a, b) => a.occurred_at !== b.occurred_at || a.agent_id !== b.agent_id || a.data?.reason !== b.data?.reason;

  function warnOnConflict(event) {
    if (!MILESTONES.has(event.type)) return;
    const conflicts = store.otherMilestones(event).filter((o) => differs(o, event));
    if (conflicts.length)
      log('warn', 'event.conflict', {
        run_id: event.run_id,
        call_id: event.call_id,
        type: event.type,
        event_id: event.event_id,
        occurred_at: new Date(event.occurred_at).toISOString(),
        conflicts_with: conflicts.map((o) => ({ event_id: o.event_id, occurred_at: new Date(o.occurred_at).toISOString(), agent_id: o.agent_id })),
      });
  }

  async function handleWebhook(req, res) {
    const raw = await readBody(req);
    // Signature first: nothing from an unauthenticated body is parsed or stored.
    if (!verifySignature(raw, req.headers['x-signature'], secret)) {
      log('warn', 'webhook.rejected', { reason: 'bad_signature', bytes: raw.length });
      return sendJson(res, 401, { error: 'invalid signature' });
    }
    const parsed = parseEvent(raw);
    if (!parsed.ok) {
      log('warn', 'webhook.rejected', { reason: 'malformed', error: parsed.error });
      return sendJson(res, 400, { error: parsed.error });
    }
    if (parsed.ignored) {
      store.addUnrecognized(parsed.unrecognized, raw.toString('utf8'));
      log('info', 'webhook.ignored', { reason: parsed.ignored, ...parsed.unrecognized });
      return sendJson(res, 202, { status: 'ignored', reason: parsed.ignored });
    }
    const { event } = parsed;
    const stored = store.add(event);
    log('info', 'webhook.accepted', { event_id: event.event_id, run_id: event.run_id, type: event.type, duplicate: !stored });
    if (stored) {
      warnOnConflict(event);
      if (!knownRuns.has(event.run_id)) {
        knownRuns.add(event.run_id);
        const runs = store.listRuns();
        for (const s of everyone()) sse(s, 'runs', runs);
      }
      schedulePush(event.run_id);
    }
    return sendJson(res, 200, { status: stored ? 'stored' : 'duplicate', event_id: event.event_id });
  }

  function handleStream(req, res, url) {
    const runId = url.searchParams.get('run_id') ?? '';
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    // Every (re)connect starts with full state, so a client that dropped
    // its connection is correct again as soon as it reconnects.
    sse(res, 'runs', store.listRuns());
    if (runId) sse(res, 'snapshot', snapshot(runId, store.eventsForRun(runId)));

    if (!subscribers.has(runId)) subscribers.set(runId, new Set());
    subscribers.get(runId).add(res);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);
    req.on('close', () => {
      clearInterval(heartbeat);
      subscribers.get(runId)?.delete(res);
      if (subscribers.get(runId)?.size === 0) subscribers.delete(runId);
    });
  }

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const method = req.method;

    if (pathname === '/webhooks/calls') {
      if (method !== 'POST') return sendJson(res, 405, { error: 'use POST' });
      return handleWebhook(req, res);
    }
    if (method !== 'GET' && method !== 'HEAD') return sendJson(res, 405, { error: 'method not allowed' });

    switch (pathname) {
      case '/api/stats': {
        const runId = url.searchParams.get('run_id');
        if (!runId) return sendJson(res, 400, { error: 'run_id is required' });
        return sendJson(res, 200, computeStats(project(store.eventsForRun(runId))));
      }
      case '/api/snapshot': {
        const runId = url.searchParams.get('run_id');
        if (!runId) return sendJson(res, 400, { error: 'run_id is required' });
        return sendJson(res, 200, snapshot(runId, store.eventsForRun(runId)));
      }
      case '/api/runs':
        return sendJson(res, 200, store.listRuns());
      case '/api/stream':
        return handleStream(req, res, url);
      case '/healthz':
        store.ping();
        return sendJson(res, 200, { ok: true });
      case '/':
      case '/index.html': {
        const html = await readFile(INDEX_HTML);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' });
        return res.end(html);
      }
      default:
        return sendJson(res, 404, { error: 'not found' });
    }
  }

  const server = createServer(async (req, res) => {
    const started = Date.now();
    try {
      await route(req, res);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (status === 500) log('error', 'request.failed', { path: req.url, error: err.stack ?? String(err) });
      if (!res.headersSent) sendJson(res, status, { error: status === 500 ? 'internal error' : err.message });
      else res.end();
    } finally {
      if (!req.url.startsWith('/api/stream'))
        log('debug', 'request', { method: req.method, path: req.url, status: res.statusCode, ms: Date.now() - started });
    }
  });

  server.on('close', () => {
    for (const t of pending.values()) clearTimeout(t);
    for (const s of everyone()) s.end();
  });
  return server;
}
