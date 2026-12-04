// #14653: GET /capacity — the dispatcher's live ledger, read-only: provider budgets (all windows,
// resets, prepaid) merged across machine snapshots, burn rate from turn telemetry, machine rows
// (the mirror of every /machines/health beat, plus seat counts from presence) and seats with
// their last turn and real model.

// Aggregates only: totals span projects, per-seat detail is filtered by the reader's project
// visibility, and nothing here reads another project's contents. The POST /machines/health branch
// is the MIRROR (lib/capacity-machines.mjs): it records the beat and returns false, so
// session.mjs's endpoint still validates and answers it.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_LOW, DEFAULT_LOW_QUOTA_PCT } from "../../lib/balances.mjs";
import { recordMachineBeat, machineHealthRows, CAPACITY_STALE_MS } from "../../lib/capacity-machines.mjs";
import { budgetsView, burnView, seatsView, machineSeatCounts } from "../../lib/capacity.mjs";
import { readScroogeLedger, scroogeReceipts } from "../../lib/dispatcher/spend.mjs";

/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: config.json is user-editable external input; lowThresholds validates its optional number/object fields at that I/O boundary, the same guard GET /balances uses. */
// The same low-balance thresholds GET /balances reads, so both views flag the same provider.
function lowThresholds() {
  try {
    const c = JSON.parse(readFileSync(join(homedir(), ".agent-bus", "config.json"), "utf8"));
    const pct = typeof c.lowQuotaPct === "number" ? c.lowQuotaPct : DEFAULT_LOW_QUOTA_PCT;
    const low = c.lowBalance && typeof c.lowBalance === "object" ? { ...DEFAULT_LOW, ...c.lowBalance } : DEFAULT_LOW;
    return { low, pct };
  } catch { return { low: DEFAULT_LOW, pct: DEFAULT_LOW_QUOTA_PCT }; }
}

// Crew USD receipts for the burn view (#14671): the scrooge one-shot ledger, mtime-cached the
// same way /economics reads it. Dispatcher usage events join the same projection when B5/B6 wire
// their store; no token-derived dollar estimates are ever fabricated here.
let spendLedgerCache = { mtimeMs: -1, receipts: [] };
function crewSpendReceipts() {
  const ledger = readScroogeLedger();
  if (ledger.mtimeMs == null) return [];
  if (ledger.mtimeMs !== spendLedgerCache.mtimeMs) {
    spendLedgerCache = { mtimeMs: ledger.mtimeMs, receipts: scroogeReceipts({ lines: ledger.rows.map((row) => row.line) }) };
  }
  return spendLedgerCache.receipts;
}

export async function routeCapacity({ req, res, P, auth, ctx }) {
  const { state, body, json, now, turnTelemetry, ONLINE_MS, PEER_TTL_MS, filterReadable } = ctx;

  if (req.method === "POST" && P === "/machines/health") {
    const b = await body(req);
    if (b) recordMachineBeat(b, now());
    return false;
  }
  if (req.method !== "GET" || P !== "/capacity") return false;

  const nowMs = now();
  const burnRows = turnTelemetry.readRows({ since: nowMs - 86400e3 });
  const lastRows = turnTelemetry.readRows({ since: nowMs - 7 * 86400e3 });
  const { low, pct } = lowThresholds();
  const seats = seatsView({ peers: state.peers, lastRows, messages: state.messages, nowMs, onlineMs: ONLINE_MS });
  const visibleSeats = filterReadable(auth, seats, (s) => s.project);
  const seatKey = (s) => `${s.persona}\u0000${s.project}`;
  const visibleKeys = new Set(visibleSeats.map(seatKey));
  // One-shot receipts have no presence seat: their visibility is project-readability of the
  // receipt itself, so a project-scoped reader still sees their dollars without seeing seats.
  const receipts = crewSpendReceipts();
  const visibleReceiptKeys = new Set(filterReadable(auth, receipts, (r) => r.project)
    .map((r) => `${r.persona || ""}\u0000${r.project || ""}`));
  const canSee = (s) => visibleKeys.has(seatKey(s)) || visibleReceiptKeys.has(seatKey(s));

  // Machine rows: the beat registry joined with seat counts; a machine that only presence knows
  // (no runner heartbeat, e.g. the operator's Mac) still lists, with nulls and its seat count.
  const seatCounts = machineSeatCounts(state.peers, nowMs, { ttlMs: PEER_TTL_MS, onlineMs: ONLINE_MS });
  const machines = [];
  const seen = new Set();
  for (const h of machineHealthRows(nowMs)) {
    seen.add(h.machine);
    const counts = seatCounts.get(h.machine);
    machines.push({ ...h, seats: counts?.seats || 0, seatsOnline: counts?.seatsOnline || 0, heartbeat: true });
  }
  for (const [machine, counts] of seatCounts) {
    if (seen.has(machine)) continue;
    machines.push({
      machine, cpuPct: null, memUsed: null, memTotal: null, cores: null, memPressurePct: null,
      swapUsed: null, swapTotal: null, diskFree: null, diskTotal: null,
      ts: null, ageMs: null, stale: true, heartbeat: false,
      seats: counts.seats, seatsOnline: counts.seatsOnline,
    });
  }
  machines.sort((a, b) => a.machine.localeCompare(b.machine));

  return json(res, 200, {
    ts: nowMs,
    budgets: budgetsView({ state, nowMs, thresholds: low, quotaPct: pct }),
    burn: burnView({ rows: burnRows, nowMs, canSee, spendReceipts: receipts }),
    machines,
    staleAfterMs: CAPACITY_STALE_MS,
    seats: visibleSeats,
  });
}
