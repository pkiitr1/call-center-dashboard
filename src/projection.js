// Folds a run's stored events into current state: calls, agents, stats.
//
// The fold does not depend on delivery order. Events are sorted by
// occurred_at (ties broken by arrival order), and each fact is merged with a
// rule that gives the same answer whatever order the events came in:
//   - call milestones (queued, ringing, answered, ended): earliest occurrence wins
//   - agent status: the status_changed with the latest occurred_at wins
// Duplicates never reach this code (the store dedupes on event_id), and even
// if they did, every rule above is idempotent.

const SLA_MS = 20_000;
export const RECENT_LIMIT = 25;

const round1 = (x) => Math.round(x * 10) / 10;

function blankCall(call_id) {
  return {
    call_id,
    from: null,
    queue: null,
    queued_at: null,
    ringing_at: null,
    ringing_agent: null,
    answered_at: null,
    agent_id: null,
    ended_at: null,
    end_reason: null,
  };
}

export function callState(c) {
  if (c.ended_at !== null) {
    if (c.answered_at !== null) return 'completed';
    return c.end_reason === 'abandoned' ? 'abandoned' : 'ended_unanswered';
  }
  if (c.answered_at !== null) return 'in_progress';
  return c.ringing_at !== null ? 'ringing' : 'waiting';
}

/** @param events rows sorted by (occurred_at, seq) ascending */
export function project(events) {
  const calls = new Map();
  const agents = new Map();
  let now = null;

  const call = (id) => {
    let c = calls.get(id);
    if (!c) calls.set(id, (c = blankCall(id)));
    return c;
  };
  const agent = (id) => {
    let a = agents.get(id);
    if (!a) agents.set(id, (a = { agent_id: id, name: null, status: null, status_at: null }));
    return a;
  };

  for (const e of events) {
    if (now === null || e.occurred_at > now) now = e.occurred_at;
    const at = e.occurred_at;
    const d = e.data ?? {};
    switch (e.type) {
      case 'call.queued': {
        const c = call(e.call_id);
        if (c.queued_at === null) Object.assign(c, { queued_at: at, from: d.from ?? null, queue: d.queue ?? null });
        break;
      }
      case 'call.ringing': {
        const c = call(e.call_id);
        if (c.ringing_at === null) Object.assign(c, { ringing_at: at, ringing_agent: e.agent_id });
        agent(e.agent_id);
        break;
      }
      case 'call.answered': {
        const c = call(e.call_id);
        if (c.answered_at === null) Object.assign(c, { answered_at: at, agent_id: e.agent_id });
        agent(e.agent_id);
        break;
      }
      case 'call.ended': {
        const c = call(e.call_id);
        if (c.ended_at === null) Object.assign(c, { ended_at: at, end_reason: d.reason });
        break;
      }
      case 'agent.status_changed': {
        const a = agent(e.agent_id);
        // Sorted ascending, so a later row always has occurred_at >= the current one.
        Object.assign(a, { status: d.status, status_at: at, name: d.name ?? a.name });
        break;
      }
    }
  }
  return { calls, agents, now };
}

export function computeStats({ calls, agents }) {
  let answered = 0, abandoned = 0, inProgress = 0, waiting = 0, timed = 0, waitSum = 0, withinSla = 0;
  for (const c of calls.values()) {
    const isAnswered = c.answered_at !== null;
    const isEnded = c.ended_at !== null;
    if (isAnswered) {
      answered++;
      if (!isEnded) inProgress++;
      // A call with no call.queued has no wait: out of the average, and outside the SLA.
      if (c.queued_at !== null) {
        const wait = c.answered_at - c.queued_at;
        timed++;
        waitSum += wait;
        if (wait <= SLA_MS) withinSla++;
      }
    } else if (isEnded) {
      if (c.end_reason === 'abandoned') abandoned++;
    } else {
      waiting++;
    }
  }
  const offered = answered + abandoned;
  const byStatus = { available: 0, on_call: 0, break: 0, offline: 0 };
  for (const a of agents.values()) if (a.status !== null && Object.hasOwn(byStatus, a.status)) byStatus[a.status]++;

  return {
    total_calls: calls.size,
    answered,
    abandoned,
    in_progress: inProgress,
    waiting,
    avg_wait_seconds: timed ? round1(waitSum / timed / 1000) : 0,
    sla_percent: offered ? round1((100 * withinSla) / offered) : 0,
    agents: byStatus,
  };
}

/** Everything the dashboard needs for one run. */
export function snapshot(runId, events) {
  const state = project(events);
  const { calls, agents, now } = state;
  const iso = (ms) => (ms === null ? null : new Date(ms).toISOString());
  const all = [...calls.values()];

  const waiting = all
    .filter((c) => c.answered_at === null && c.ended_at === null)
    .map((c) => ({
      call_id: c.call_id,
      from: c.from,
      queue: c.queue,
      state: callState(c),
      ringing_agent: c.ringing_agent,
      waited_seconds: c.queued_at !== null && now !== null ? Math.max(0, (now - c.queued_at) / 1000) : null,
    }))
    .sort((a, b) => (b.waited_seconds ?? -1) - (a.waited_seconds ?? -1));

  const activeCallByAgent = new Map();
  for (const c of all) if (c.answered_at !== null && c.ended_at === null) activeCallByAgent.set(c.agent_id, c.call_id);

  const agentList = [...agents.values()]
    .map((a) => ({
      agent_id: a.agent_id,
      name: a.name,
      status: a.status ?? 'unknown',
      since: iso(a.status_at),
      current_call: activeCallByAgent.get(a.agent_id) ?? null,
    }))
    .sort((a, b) => a.agent_id.localeCompare(b.agent_id, undefined, { numeric: true }));

  const lastActivity = (c) => Math.max(c.ended_at ?? 0, c.answered_at ?? 0, c.queued_at ?? 0);
  const recent = all
    .filter((c) => c.answered_at !== null || c.ended_at !== null)
    .sort((a, b) => lastActivity(b) - lastActivity(a))
    .slice(0, RECENT_LIMIT)
    .map((c) => ({
      call_id: c.call_id,
      from: c.from,
      outcome: callState(c),
      agent_id: c.agent_id,
      wait_seconds: c.answered_at !== null && c.queued_at !== null ? (c.answered_at - c.queued_at) / 1000 : null,
      queued_at: iso(c.queued_at),
      ended_at: iso(c.ended_at),
    }));

  return { run_id: runId, now: iso(now), stats: computeStats(state), waiting, agents: agentList, recent };
}
