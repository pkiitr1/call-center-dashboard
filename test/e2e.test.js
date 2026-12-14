// Boots the real HTTP server on a random port with an in-memory database and
// runs the bundled simulator against it, plus the error-path contract checks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { openStore } from '../src/store.js';
import { createApp } from '../src/app.js';
import { run } from '../simulator/sim.mjs';

const SECRET = 'test-secret';
let server, base;

before(async () => {
  server = createApp({ store: openStore(':memory:'), secret: SECRET });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});

const post = (body, sig) =>
  fetch(`${base}/webhooks/calls`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(sig !== null && { 'x-signature': sig ?? 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex') }) },
    body,
  });
const stats = async (runId) => (await fetch(`${base}/api/stats?run_id=${encodeURIComponent(runId)}`)).json();

for (const seed of [1, 42, 2026]) {
  test(`simulator: every check passes (seed ${seed})`, async () => {
    const report = await run({ url: `${base}/webhooks/calls`, secret: SECRET, pack: 'all', seed, rate: 2000, settleMs: 50 });
    const failed = report.checks.filter((c) => !c.pass).map((c) => ({ check: c.check, wrong: c.wrong_metrics, problems: c.delivery_problems }));
    assert.deepEqual(failed, []);
  });
}

const valid = (id, extra = {}) =>
  JSON.stringify({ event_id: id, run_id: 'err-run', type: 'call.queued', occurred_at: '2026-01-15T23:50:00Z', call_id: id, data: { from: '+1', queue: 'q' }, ...extra });

test('wrong or missing signature: 401 and nothing stored', async () => {
  assert.equal((await post(valid('x1'), 'sha256=' + '0'.repeat(64))).status, 401);
  assert.equal((await post(valid('x2'), null)).status, 401);
  assert.equal((await stats('err-run')).total_calls, 0);
});

test('malformed body: 400 and nothing stored', async () => {
  assert.equal((await post('{oops')).status, 400);
  assert.equal((await post(valid('x3', { occurred_at: 'not a date' }))).status, 400);
  assert.equal((await post(valid('x4', { call_id: undefined }))).status, 400);
  assert.equal((await stats('err-run')).total_calls, 0);
});

test('unknown event type: 2xx and ignored', async () => {
  const res = await post(valid('x5', { type: 'call.recorded' }));
  assert.ok(res.status >= 200 && res.status < 300);
  assert.equal((await stats('err-run')).total_calls, 0);
});

test('duplicate delivery: 2xx both times, stored once', async () => {
  assert.equal((await post(valid('d1', { run_id: 'dup-run' }))).status, 200);
  const again = await post(valid('d1', { run_id: 'dup-run' }));
  assert.equal(again.status, 200);
  assert.equal((await again.json()).status, 'duplicate');
  assert.equal((await stats('dup-run')).total_calls, 1);
});

test('stats without run_id is a 400; unknown run is all zeros', async () => {
  assert.equal((await fetch(`${base}/api/stats`)).status, 400);
  const s = await stats('never-seen');
  assert.equal(s.total_calls, 0);
  assert.deepEqual(s.agents, { available: 0, on_call: 0, break: 0, offline: 0 });
});

test('stream sends a full snapshot on connect', async () => {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/stream?run_id=dup-run`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  let text = '';
  while (!text.includes('event: snapshot')) text += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  assert.match(text, /"run_id":"dup-run"/);
});
