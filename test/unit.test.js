import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { verifySignature, parseEvent } from '../src/validate.js';
import { project, computeStats } from '../src/projection.js';

const sign = (body, secret = 's') => 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
const buf = (o) => Buffer.from(typeof o === 'string' ? o : JSON.stringify(o));
const base = { event_id: 'e1', run_id: 'r', occurred_at: '2026-01-15T23:52:07.000Z' };

test('signature: accepts the right HMAC, rejects anything else', () => {
  const body = buf({ a: 1 });
  assert.equal(verifySignature(body, sign(body), 's'), true);
  assert.equal(verifySignature(body, sign(body, 'other'), 's'), false);
  assert.equal(verifySignature(body, undefined, 's'), false);
  assert.equal(verifySignature(body, sign(body).slice(7), 's'), false); // missing "sha256=" prefix
  assert.equal(verifySignature(body, 'sha256=zz', 's'), false);
  assert.equal(verifySignature(buf({ a: 2 }), sign(body), 's'), false); // body tampered
});

test('parse: malformed bodies are rejected', () => {
  const bad = [
    '{not json',
    '[]',
    'null',
    { ...base, call_id: 'c1', data: { from: 'x', queue: 'q' } }, // missing type
    { ...base, type: 'call.queued', data: { from: 'x', queue: 'q' } }, // missing call_id
    { ...base, type: 'call.queued', call_id: 'c1', occurred_at: 'yesterday', data: { from: 'x', queue: 'q' } },
    { ...base, type: 'call.answered', call_id: 'c1' }, // missing agent_id
    { ...base, type: 'call.ended', call_id: 'c1', data: { reason: 'exploded' } },
    { ...base, type: 'agent.status_changed', agent_id: 'a1', data: { status: 'napping', name: 'A' } },
    { run_id: 'r', type: 'call.ended', call_id: 'c1', occurred_at: base.occurred_at, data: { reason: 'completed' } }, // no event_id
    { ...base, event_id: 7, type: 'call.ended', call_id: 'c1', data: { reason: 'completed' } }, // non-string event_id
  ];
  for (const b of bad) assert.equal(parseEvent(buf(b)).ok, false, JSON.stringify(b));
});

test('parse: unknown types are acknowledged but ignored', () => {
  const r = parseEvent(buf({ ...base, type: 'call.transferred', call_id: 'c1' }));
  assert.equal(r.ok, true);
  assert.ok(r.ignored);
  assert.equal(r.event, undefined);
});

test('parse: a valid event is normalised', () => {
  const r = parseEvent(buf({ ...base, type: 'call.answered', call_id: 'c1', agent_id: 'a1' }));
  assert.equal(r.ok, true);
  assert.equal(r.event.occurred_at, Date.parse(base.occurred_at));
});

const T = Date.parse('2026-01-15T23:50:00Z');
const ev = (type, s, f = {}) => ({ type, occurred_at: T + s * 1000, call_id: null, agent_id: null, data: {}, ...f });
const sorted = (events) => [...events].sort((a, b) => a.occurred_at - b.occurred_at);
const stats = (events) => computeStats(project(sorted(events)));

test('stats: empty run is all zeros', () => {
  assert.deepEqual(stats([]), {
    total_calls: 0, answered: 0, abandoned: 0, in_progress: 0, waiting: 0,
    avg_wait_seconds: 0, sla_percent: 0, agents: { available: 0, on_call: 0, break: 0, offline: 0 },
  });
});

test('stats: SLA boundary is inclusive at exactly 20.000s', () => {
  const events = [];
  [20, 20.001, 19.999].forEach((w, i) => {
    const c = `c${i}`;
    events.push(ev('call.queued', i * 100, { call_id: c, data: { from: 'x', queue: 'q' } }));
    events.push(ev('call.answered', i * 100 + w, { call_id: c, agent_id: 'a1' }));
  });
  const s = stats(events);
  assert.equal(s.answered, 3);
  assert.equal(s.sla_percent, 66.7);
});

test('stats: call without call.queued counts, but has no wait and misses SLA', () => {
  const s = stats([
    ev('call.queued', 0, { call_id: 'c1', data: { from: 'x', queue: 'q' } }),
    ev('call.answered', 10, { call_id: 'c1', agent_id: 'a1' }),
    ev('call.answered', 12, { call_id: 'c2', agent_id: 'a2' }), // queued never arrived
  ]);
  assert.equal(s.total_calls, 2);
  assert.equal(s.answered, 2);
  assert.equal(s.avg_wait_seconds, 10);
  assert.equal(s.sla_percent, 50);
});

test('stats: late ringing after end does not reopen a call', () => {
  const s = stats([
    ev('call.queued', 0, { call_id: 'c1', data: { from: 'x', queue: 'q' } }),
    ev('call.answered', 5, { call_id: 'c1', agent_id: 'a1' }),
    ev('call.ended', 50, { call_id: 'c1', data: { reason: 'completed' } }),
    ev('call.ringing', 3.5, { call_id: 'c1', agent_id: 'a1' }),
  ]);
  assert.equal(s.in_progress, 0);
  assert.equal(s.waiting, 0);
  assert.equal(s.answered, 1);
});

test('stats: agent status is the latest by occurred_at; silent agents are not counted', () => {
  const s = stats([
    ev('agent.status_changed', 10, { agent_id: 'a1', data: { status: 'on_call', name: 'A' } }),
    ev('agent.status_changed', 5, { agent_id: 'a1', data: { status: 'available', name: 'A' } }),
    ev('call.answered', 3, { call_id: 'c1', agent_id: 'ghost' }),
  ]);
  assert.deepEqual(s.agents, { available: 0, on_call: 1, break: 0, offline: 0 });
});

test('stats: answered-then-abandoned counts as answered only', () => {
  const s = stats([
    ev('call.queued', 0, { call_id: 'c1', data: { from: 'x', queue: 'q' } }),
    ev('call.answered', 5, { call_id: 'c1', agent_id: 'a1' }),
    ev('call.ended', 9, { call_id: 'c1', data: { reason: 'abandoned' } }),
  ]);
  assert.equal(s.answered, 1);
  assert.equal(s.abandoned, 0);
});
