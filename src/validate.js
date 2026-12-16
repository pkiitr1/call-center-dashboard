// Signature verification and webhook payload validation.
// Pure functions: no I/O, so they are easy to test.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const CALL_REASONS = new Set(['completed', 'abandoned']);
export const AGENT_STATUSES = new Set(['available', 'on_call', 'break', 'offline']);

// Fields each known event type must carry, from the webhook contract.
const nonEmpty = (v) => typeof v === 'string' && v.length > 0;
const REQUIRED = {
  'call.queued': (e) => need(e, 'call_id') ?? needData(e, 'from') ?? needData(e, 'queue'),
  'call.ringing': (e) => need(e, 'call_id') ?? need(e, 'agent_id'),
  'call.answered': (e) => need(e, 'call_id') ?? need(e, 'agent_id'),
  'call.ended': (e) => need(e, 'call_id') ?? needData(e, 'reason') ?? oneOf(e, 'reason', CALL_REASONS),
  'agent.status_changed': (e) => need(e, 'agent_id') ?? needData(e, 'status') ?? needData(e, 'name') ?? oneOf(e, 'status', AGENT_STATUSES),
};

// Says what was sent and what is allowed, so a vendor adding a new value can see why it was refused.
function oneOf(e, field, allowed) {
  const value = e.data[field];
  return allowed.has(value) ? null : `data.${field} ${JSON.stringify(value)} is not one of: ${[...allowed].join(', ')}`;
}

function need(e, field) {
  return nonEmpty(e[field]) ? null : `${field} is required`;
}
function needData(e, field) {
  if (e.data === null || typeof e.data !== 'object' || Array.isArray(e.data)) return 'data must be an object';
  return nonEmpty(e.data[field]) ? null : `data.${field} is required`;
}

export const isKnownType = (type) => Object.hasOwn(REQUIRED, type);

/**
 * Checks `X-Signature: sha256=<hex>` against HMAC-SHA256(rawBody, secret).
 * Constant-time comparison; any malformed header is simply "not valid".
 */
export function verifySignature(rawBody, header, secret) {
  if (typeof header !== 'string') return false;
  const m = /^sha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  if (!m) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(m[1], 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Parses and validates a raw webhook body.
 * Returns one of:
 *   { ok: true, event }           a known, valid event to store
 *   { ok: true, ignored: reason } valid JSON with an event type we do not know
 *   { ok: false, error }          malformed: respond 400
 */
export function parseEvent(rawBody) {
  let e;
  try {
    e = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return { ok: false, error: 'body is not valid JSON' };
  }
  if (e === null || typeof e !== 'object' || Array.isArray(e)) return { ok: false, error: 'body must be a JSON object' };
  if (!nonEmpty(e.type)) return { ok: false, error: 'type is required' };
  if (!isKnownType(e.type))
    return { ok: true, ignored: `unknown event type ${e.type}`, unrecognized: { event_id: nonEmpty(e.event_id) ? e.event_id : null, run_id: nonEmpty(e.run_id) ? e.run_id : null, type: e.type } };

  const envelope = need(e, 'event_id') ?? need(e, 'run_id') ?? need(e, 'occurred_at');
  if (envelope) return { ok: false, error: envelope };
  const occurredAt = Date.parse(e.occurred_at);
  if (Number.isNaN(occurredAt)) return { ok: false, error: 'occurred_at is not a valid timestamp' };
  if (e.data !== undefined && (e.data === null || typeof e.data !== 'object' || Array.isArray(e.data)))
    return { ok: false, error: 'data must be an object' };

  const fieldError = REQUIRED[e.type](e);
  if (fieldError) return { ok: false, error: fieldError };

  return {
    ok: true,
    event: {
      event_id: e.event_id,
      run_id: e.run_id,
      type: e.type,
      occurred_at: occurredAt,
      call_id: e.type.startsWith('call.') ? e.call_id : null,
      agent_id: nonEmpty(e.agent_id) ? e.agent_id : null,
      data: e.data ?? {},
    },
  };
}
