// #14653: the pure views behind GET /capacity and `trantor capacity` — budgets (windows, resets,
// prepaid, merged across machine snapshots), burn rate from turn telemetry, seats with their last
// turn, machine rows joined with seat counts, and online-seat faults (#14662). #14671: the burn
// rate now carries crew USD spend from real receipts — slice 2 reported turns/tokens only.

// Unknown values stay null; ages ride along so a consumer can say HOW unknown ("12m old", "no
// beat"). Pure: a function over the hub's state and telemetry rows, so tests feed fixtures.
import { fmtReset, isLow, DEFAULT_LOW, DEFAULT_LOW_QUOTA_PCT } from "./balances.mjs";
import { crewSpend } from "./dispatcher/spend.mjs";

const GiB = 1024 ** 3;
const SUCCESS_OUTCOMES = new Set(["completed", "asked", "blocked"]);

export function budgetsView({ state, nowMs, thresholds = DEFAULT_LOW, quotaPct = DEFAULT_LOW_QUOTA_PCT }) {
  const snapshots = [];
  const global = state.balances;
  if (global && (global.ts || 0) > 0 && Array.isArray(global.entries)) {
    snapshots.push({ machine: "", ts: global.ts, by: global.by || "", entries: global.entries });
  }
  for (const [machine, snap] of Object.entries(state.balancesByMachine || {})) {
    if (!snap || !Array.isArray(snap.entries)) continue;
    snapshots.push({ machine: String(machine), ts: snap.ts || 0, by: snap.by || "", entries: snap.entries });
  }
  snapshots.sort((a, b) => a.ts - b.ts);
  // Freshest snapshot per provider wins; a machine's stale copy never shadows a fresher one.
  const byProvider = new Map();
  for (const snap of snapshots) {
    for (const e of snap.entries) {
      if (!e || !e.provider) continue;
      byProvider.set(String(e.provider), { e, machine: snap.machine, snapTs: snap.ts });
    }
  }
  const providers = [...byProvider.values()].map(({ e, machine, snapTs }) => ({
    provider: String(e.provider),
    label: e.label || e.provider,
    kind: e.kind || "",
    ok: e.ok !== false,
    machine,
    ageMs: snapTs ? Math.max(0, nowMs - snapTs) : null,
    error: e.error || null,
    plan: e.plan || null,
    via: e.via || null,
    remaining: numberOrNull(e.remaining),
    currency: e.currency || null,
    unlimited: e.unlimited === true,
    remainingPct: numberOrNull(e.remainingPct),
    resetTime: numberOrNull(e.resetTime),
    detail: e.detail || null,
    windows: (Array.isArray(e.windows) ? e.windows : [])
      .map((w) => ({
        name: w?.name || "",
        usedPct: numberOrNull(w?.usedPct),
        resetsAt: numberOrNull(w?.resetsAt),
        locked: w?.locked || null,
      })),
    low: isLow(e, thresholds, quotaPct),
  }));
  const newest = snapshots.reduce((acc, s) => Math.max(acc, s.ts || 0), 0);
  return {
    snapshots: snapshots.map((s) => ({ machine: s.machine, ts: s.ts, ageMs: s.ts ? Math.max(0, nowMs - s.ts) : null })),
    providers,
    snapshotTs: newest || null,
    snapshotAgeMs: newest ? Math.max(0, nowMs - newest) : null,
    stale: snapshots.length === 0 || nowMs - newest > 6 * 3600e3,
  };
}

// Burn rate per trailing window (1h for "right now", 24h for the pace). Totals count every row
// (an aggregate); bySeat lists only seats the reader may see. spendReceipts (#14671) carry the
// CREW's real USD outflow — one-shot and dispatcher receipts, never token-derived estimates;
// unknown receipts count, they never sum as zero.
export function burnView({ rows, nowMs, canSee = () => true, spendReceipts = [] }) {
  const spend = crewSpend({ receipts: spendReceipts, nowMs });
  const windows = {};
  for (const [name, spanMs] of [["1h", 3600e3], ["24h", 86400e3]]) {
    const sinceMs = nowMs - spanMs;
    const inWindow = rows.filter((r) => Number(r?.ts) >= sinceMs);
    const hours = spanMs / 3600e3;
    const seats = new Map();
    for (const r of inWindow) {
      const key = `${r.persona}\u0000${r.project}`;
      const seat = seats.get(key) || { persona: r.persona || "", project: r.project || "", agent: r.agent || "", turns: 0, tokens: 0, failures: 0, lastTs: null };
      seat.turns += 1;
      seat.tokens += Number(r.tokens) || 0;
      if (!SUCCESS_OUTCOMES.has(r.outcome)) seat.failures += 1;
      if (seat.lastTs == null || Number(r.ts) > seat.lastTs) seat.lastTs = Number(r.ts);
      seats.set(key, seat);
    }
    for (const seat of (spend.windows[name] || {}).bySeat || []) {
      const key = `${seat.persona}\u0000${seat.project}`;
      const existing = seats.get(key);
      if (existing) {
        existing.spendUsdMicros = seat.spendUsdMicros;
        existing.spendCalls = seat.calls;
      } else {
        seats.set(key, { persona: seat.persona, project: seat.project, agent: "",
          turns: 0, tokens: 0, failures: 0, lastTs: null,
          spendUsdMicros: seat.spendUsdMicros, spendCalls: seat.calls });
      }
    }
    const spendWindow = spend.windows[name] || { spendUsdMicros: 0, billedUsdMicros: 0, estimatedUsdMicros: 0, unknownCount: 0 };
    windows[name] = {
      sinceMs,
      hours,
      turns: inWindow.length,
      tokens: inWindow.reduce((acc, r) => acc + (Number(r.tokens) || 0), 0),
      turnsPerHour: inWindow.length ? +(inWindow.length / hours).toFixed(2) : 0,
      tokensPerHour: inWindow.length ? +((inWindow.reduce((acc, r) => acc + (Number(r.tokens) || 0), 0)) / hours).toFixed(0) : 0,
      spendUsdMicros: spendWindow.spendUsdMicros,
      spendBilledUsdMicros: spendWindow.billedUsdMicros,
      spendEstimatedUsdMicros: spendWindow.estimatedUsdMicros,
      spendUnknownCount: spendWindow.unknownCount,
      bySeat: [...seats.values()].filter((s) => canSee(s)).sort((a, b) => b.turns - a.turns || (b.spendUsdMicros || 0) - (a.spendUsdMicros || 0)),
    };
  }
  return { windows };
}

export const UNCONSUMED_WORK_MS = 30 * 60e3;

// A heartbeat is not consumption. Only direct wake-worthy work counts: broadcasts, receipts and
// batched FYI context do not owe the seat a turn. deliveredUpTo is the hub's monotonic hand-off mark.
export function seatWorkFlags({ messages = [], session, deliveredUpTo = 0, nowMs, online, stuckAfterMs = UNCONSUMED_WORK_MS }) {
  const waiting = messages.filter(m => m && m.to === session && m.from !== session && Number(m.id) > Number(deliveredUpTo || 0)
    && m.wake !== false && m.kind !== "status" && m.kind !== "receipt" && Number.isFinite(Number(m.ts)));
  const oldestTs = waiting.length ? Math.min(...waiting.map(m => Number(m.ts))) : null;
  const unconsumedWork = oldestTs == null ? null : { count: waiting.length, oldestTs, ageMs: Math.max(0, nowMs - oldestTs) };
  const stuck = online && unconsumedWork?.ageMs > stuckAfterMs;
  return { flags: stuck ? ["unconsumed-work"] : [], fault: stuck ? "alive-but-turnless" : "", unconsumedWork };
}

// Seat rows from presence, with the last turn from telemetry. lastRows are the (bounded) recent
// rows the route already read — not re-queried here, so the view stays pure.
export function seatsView({ peers, lastRows, messages = [], nowMs, onlineMs, stuckAfterMs = UNCONSUMED_WORK_MS }) {
  const lastBySeat = new Map();
  for (const r of lastRows) {
    const key = `${r.persona}\u0000${r.project}`;
    const cur = lastBySeat.get(key);
    if (!cur || Number(r.ts) > cur.ts) lastBySeat.set(key, { ts: Number(r.ts), outcome: r.outcome || "", model: r.model || "", verdict: r.verdict || "", stderrTail: r.stderrTail || "" });
  }
  return Object.entries(peers || {})
    .map(([session, p]) => {
      const persona = session.includes(":") ? session.slice(0, session.indexOf(":")) : session;
      const last = lastBySeat.get(`${persona}\u0000${p.project || ""}`) || null;
      const online = p.lastSeen > nowMs - onlineMs;
      const work = seatWorkFlags({ messages, session, deliveredUpTo: p.deliveredUpTo, nowMs, online, stuckAfterMs });
      return {
        session,
        project: p.project || "",
        persona,
        kind: p.kind || "",
        status: p.status || "",
        phase: p.phase || "",
        model: p.model || "",
        llm: p.llm || "",
        machine: p.machine || "",
        lastSeen: p.lastSeen || 0,
        ageMs: p.lastSeen ? Math.max(0, nowMs - p.lastSeen) : null,
        online,
        ...work,
        lastTurn: last ? { ...last, ageMs: Math.max(0, nowMs - last.ts) } : null,
      };
    })
    .sort((a, b) => (b.online - a.online) || (b.lastSeen - a.lastSeen) || a.session.localeCompare(b.session));
}

// Seat counts per machine from presence (the runner cannot know its siblings): total seats seen
// within the TTL window, and how many are online right now.
export function machineSeatCounts(peers, nowMs, { ttlMs, onlineMs }) {
  const counts = new Map();
  for (const p of Object.values(peers || {})) {
    const machine = String(p.machine || "");
    if (!machine || !p.lastSeen || p.lastSeen < nowMs - ttlMs) continue;
    const row = counts.get(machine) || { machine, seats: 0, seatsOnline: 0 };
    row.seats += 1;
    if (p.lastSeen > nowMs - onlineMs) row.seatsOnline += 1;
    counts.set(machine, row);
  }
  return counts;
}

const numberOrNull = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

// ---- printing helpers (CLI + tests) ------------------------------------------------------------

export function fmtBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "unknown";
  if (bytes >= GiB) return `${(bytes / GiB).toFixed(1)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MiB`;
  return `${Math.round(bytes / 1024)} KiB`;
}

export function fmtAge(ms) {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "unknown";
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function fmtCount(n) {
  if (n == null || !Number.isFinite(n)) return "unknown";
  if (n >= 1e6) return `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${+(n / 1e3).toFixed(1)}k`;
  return String(Math.round(n));
}

export { fmtReset };
