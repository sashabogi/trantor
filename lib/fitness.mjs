// #14672 (B2): verified fitness — A sample is judged only through
// independent acceptance: exit 0 is pending, a verifier's pass is the only success, task/drill
// failures and bounces are negative, infra never counts. Cells pool, probability is beta(1,1),
// and card-cycle keeps every attempt. Operational "completed" stats stay untouched.

import { classifyAttemptVerification } from './dispatcher/acceptance.mjs';

const INFRA_REASONS = new Set([
  "auth", "backend-error", "cut-signal", "exhausted", "killed", "missing-cli",
  "permission-rejected", "provider-rejected", "rate-limited", "refused",
]);
const INFRA_OUTCOMES = new Set(["cut", "stalled"]);
// §4: `asked`, `blocked`, `testing` and process exit 0 stay pending until judged.
const PENDING_OUTCOMES = new Set(["completed", "asked", "blocked", "testing"]);
// §4: known task kinds; unknown strings skip kind-specific cells and pool without kind.
const KNOWN_KINDS = new Set(["ui", "frontend-logic", "backend", "hub", "cli", "rust-native",
  "test-fix", "research", "review", "docs"]);
const WINDOW_MS = 30 * 86400e3;
const MIN_CELL_SAMPLES = 5;
const POOL_SHORT = { exact: "exact", "without-machine": "no-machine", "without-kind": "no-kind",
  "without-effort": "no-effort", prior: "prior" };
export const FITNESS_SOURCE_VERSION = "dispatcher-verified-1";

export function providerForModel(harness, model) {
  const known = { claude: "anthropic", codex: "openai", kimi: "moonshot" };
  if (known[harness]) return known[harness];
  const id = String(model || "");
  return id.includes("/") ? id.split("/")[0] : String(harness || "unknown");
}

export function effortName(effort) {
  if (!effort) return "unknown";
  return String(effort.params?.reasoning_effort || effort.params?.effort || "default");
}

export function isInfraFailure(outcome, reason = "") {
  return INFRA_OUTCOMES.has(outcome) || INFRA_REASONS.has(reason);
}

// Model attribution preserves slice 3's order — observed model first, never a requested
// candidate model: an unknown actual model is not guessed (D9).
export function modelOf(attempt) {
  return String(attempt?.actualModel || attempt?.model || "unknown");
}

function timeMs(value) {
  if (Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value || ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const rounded = value => Math.round(value * 1000) / 1000;
const compare = (a, b) => Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b)));

function dimsOf(attempt) {
  const model = modelOf(attempt);
  const kind = String(attempt.taskKind || attempt.task_kind || "");
  return {
    provider: String(attempt.provider || providerForModel(attempt.harness, model)),
    model,
    effort: String(attempt.effort || "unknown"),
    harness: String(attempt.harness || "unknown"),
    kind: KNOWN_KINDS.has(kind) ? kind : null,
    difficulty: String(attempt.difficulty || "unknown"),
    machine: String(attempt.machine || "unknown"),
    contract: String(attempt.contract || "unknown"),
    clockProfile: String(attempt.clockProfile || "unknown"),
  };
}

function infraOf(attempt) {
  return attempt.infraFailure === true || attempt.infra_failure === true
    || isInfraFailure(attempt.outcome, attempt.reason);
}

// One attempt's verified outcome class: 'infra' (never a quality sample), 'success' (verifier
// acceptance passed), 'failure' (failed drill/task failure/bounce), 'pending' (not yet judged —
// operational completion is not success).
export function classifyAttempt(attempt) {
  if (infraOf(attempt)) return "infra";
  const verification = classifyAttemptVerification(attempt);
  if (verification.status === "accepted") return "success";
  if (verification.status === "failed") return "failure";
  if (PENDING_OUTCOMES.has(String(attempt.outcome))) return "pending";
  return "failure";
}

const exactKey = d => JSON.stringify([d.contract, d.clockProfile, d.provider, d.model, d.effort, d.harness, d.kind, d.difficulty, d.machine]);
const dropMachine = d => JSON.stringify([d.contract, d.clockProfile, d.provider, d.model, d.effort, d.harness, d.kind, d.difficulty]);
const dropKind = d => JSON.stringify([d.contract, d.clockProfile, d.provider, d.model, d.effort, d.harness, d.difficulty]);
const dropEffort = d => JSON.stringify([d.contract, d.clockProfile, d.provider, d.model, d.harness, d.difficulty]);
const POOLS = [["without-machine", dropMachine], ["without-kind", dropKind], ["without-effort", dropEffort]];

// Aggregate judged attempts of one (possibly reduced) cell: beta(1,1) inputs and medians of the
// judged attempts with known observations. Pending and unknown costs never enter as zeros.
function levelIndex(samples, reduce) {
  const map = new Map();
  for (const sample of samples) {
    if (sample.cls !== "success" && sample.cls !== "failure") continue;
    const key = reduce(sample.dims);
    const entry = map.get(key) || { judged: 0, passes: 0, durations: [], tokens: [] };
    entry.judged++;
    if (sample.cls === "success") entry.passes++;
    if (sample.durationMs !== null) entry.durations.push(sample.durationMs);
    if (sample.tokens !== null) entry.tokens.push(sample.tokens);
    map.set(key, entry);
  }
  return map;
}

// The versioned capability prior for one cell (§2 Policy.qualityPriors): matched on the five
// prior dimensions, deterministically the newest source. An unknown kind or effort matches no
// prior — the row stays display-only rather than guessed.
function priorFor(priors, dims) {
  const matching = priors.filter(prior =>
    String(prior?.provider) === dims.provider && String(prior?.model) === dims.model
    && String(prior?.effort) === dims.effort && String(prior?.difficulty) === dims.difficulty
    && dims.kind !== null && String(prior?.kind) === dims.kind);
  if (!matching.length) return null;
  matching.sort((a, b) => (Number(b?.sourceDateMs) - Number(a?.sourceDateMs)) || compare(a?.source, b?.source));
  return matching[0];
}

// The verified fitness report: trailing-30-day cells on the execution dimensions, pooling machine ->
// kind -> effort -> prior under five judged samples, beta(1,1) probability, medians, and the
// card-cycle metrics of every card seen. `trantor fitness` prints this.
export function aggregateFitness(attempts, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const windowMs = Number.isFinite(options.windowMs) ? options.windowMs : WINDOW_MS;
  const windowStartMs = nowMs - windowMs;
  const priors = Array.isArray(options.priors) ? options.priors : [];
  const input = Array.isArray(attempts) ? attempts : [];
  const samples = [];
  let pending = 0, excludedInfra = 0, outsideWindow = 0;

  for (const attempt of input) {
    if (!attempt) continue;
    const end = timeMs(attempt.end);
    if (end !== null && end < windowStartMs) { outsideWindow++; continue; }
    const cls = classifyAttempt(attempt);
    if (cls === "infra") excludedInfra++;
    if (cls === "pending") pending++;
    const start = timeMs(attempt.start);
    const tokens = Number.isFinite(attempt.tokens) && attempt.tokens >= 0 ? attempt.tokens : null;
    samples.push({ dims: dimsOf(attempt), cls, attempt,
      durationMs: start !== null && end !== null && end >= start ? end - start : null, tokens });
  }

  const exact = levelIndex(samples, exactKey);
  const pooled = new Map(POOLS.map(([name, reduce]) => [name, levelIndex(samples, reduce)]));
  const buckets = new Map();
  for (const sample of samples) {
    const key = exactKey(sample.dims);
    const bucket = buckets.get(key) || { dims: sample.dims, samples: 0, pending: 0, infra: 0 };
    if (sample.cls === "pending") { bucket.pending++; buckets.set(key, bucket); continue; }
    if (sample.cls === "infra") { bucket.infra++; buckets.set(key, bucket); continue; }
    bucket.samples++;
    buckets.set(key, bucket);
  }

  // Only cells with at least one judged sample render: `trantor fitness` shows verified samples
  // only, and a pending-only cell is not a measurement (its counts live in the report totals).
  const rows = [...buckets.entries()].filter(([, bucket]) => bucket.samples >= 1).map(([key, bucket]) => {
    const dims = bucket.dims;
    let level = exact.get(key);
    let poolLevel = "exact";
    if (!level || level.judged < MIN_CELL_SAMPLES) {
      level = null;
      for (const [name, reduce] of POOLS) {
        const candidate = pooled.get(name).get(reduce(dims));
        if (candidate && candidate.judged >= MIN_CELL_SAMPLES) { level = candidate; poolLevel = name; break; }
      }
      if (!level) poolLevel = "prior";
    }
    const prior = poolLevel === "prior" ? priorFor(priors, dims) : null;
    const passes = level ? level.passes : prior ? Number(prior.successPseudoCount) : null;
    const judged = level ? level.judged : prior ? Number(prior.successPseudoCount) + Number(prior.failurePseudoCount) : null;
    const probability = level ? (level.passes + 1) / (level.judged + 2)
      : prior ? Number(prior.capabilityScorePpm) / 1e6 : null;
    return {
      key,
      row: {
        provider: dims.provider, model: dims.model, effort: dims.effort, harness: dims.harness,
        taskKind: dims.kind === null ? "(unknown)" : dims.kind, difficulty: dims.difficulty, machine: dims.machine,
        contract: dims.contract, clockProfile: dims.clockProfile,
        samples: bucket.samples, pending: bucket.pending, infra: bucket.infra, poolLevel,
        judged, passes, failures: level ? level.judged - level.passes : prior ? Number(prior.failurePseudoCount) : null,
        probability: probability === null ? null : rounded(probability),
        probabilityPpm: probability === null ? null : Math.round(probability * 1e6),
        medianDurationMs: level ? median(level.durations) : prior ? Number(prior.durationMs) : null,
        medianTokens: level ? median(level.tokens) : prior ? Number(prior.tokenEstimate) : null,
        sourceVersion: level ? FITNESS_SOURCE_VERSION : prior ? String(prior.source) : FITNESS_SOURCE_VERSION,
      },
    };
  }).sort((a, b) => compare(a.key, b.key)).map(entry => entry.row);

  return {
    unboundVerdicts: options.unboundVerdicts ?? 0,
    attempts: input.length, samples: rows.reduce((n, row) => n + row.samples, 0), pending,
    excludedInfra, outsideWindow, windowStartMs, windowEndMs: nowMs,
    sourceVersion: FITNESS_SOURCE_VERSION, rows, cards: cardCycleMetrics(input),
  };
}

// Card-cycle metrics (§4): every attempt's cost, elapsed time from ready to independent
// acceptance (waits, retries, review included), and the rescues the card needed. A rescuing
// attempt never inherits its predecessor's failure: each attempt is its own outcome alone.
export function cardCycleMetrics(attempts, options = {}) {
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const cards = new Map();
  for (const attempt of Array.isArray(attempts) ? attempts : []) {
    if (!attempt) continue;
    const card = Number(attempt.card);
    if (!Number.isSafeInteger(card) || card < 1) continue;
    const project = String(attempt.project || "unknown");
    const key = `${project}\u0000${card}`;
    const entry = cards.get(key) || { project, card, attempts: 0, judged: 0, failures: 0,
      cumulativeTokens: 0, unknownTokens: 0, readyMs: null, acceptedAtMs: null, cycleMs: null,
      firstStartMs: null, lastEndMs: null, wallMs: null, status: "pending", rescues: 0, acceptedBy: null };
    const cls = classifyAttempt(attempt);
    entry.attempts++;
    if (cls === "success" || cls === "failure") entry.judged++;
    if (cls === "failure") entry.failures++;
    if (Number.isFinite(attempt.tokens) && attempt.tokens >= 0) entry.cumulativeTokens += attempt.tokens;
    else entry.unknownTokens++;
    const start = timeMs(attempt.start), end = timeMs(attempt.end);
    const ready = attempt.readyMs !== undefined ? timeMs(attempt.readyMs) : start;
    if (ready !== null && (entry.readyMs === null || ready < entry.readyMs)) entry.readyMs = ready;
    if (start !== null && (entry.firstStartMs === null || start < entry.firstStartMs)) entry.firstStartMs = start;
    if (end !== null && (entry.lastEndMs === null || end > entry.lastEndMs)) entry.lastEndMs = end;
    if (cls === "success") {
      const atMs = timeMs(attempt.acceptance?.atMs);
      if (atMs !== null && atMs > 0 && (entry.acceptedAtMs === null || atMs > entry.acceptedAtMs)) {
        entry.acceptedAtMs = atMs;
        entry.acceptedBy = String(attempt.acceptance?.verifier || "");
      }
    }
    if (attempt.parentAttemptId) entry.rescues++;
    entry.status = entry.acceptedAtMs !== null ? "accepted" : entry.failures > 0 ? "failed" : "pending";
    entry.cycleMs = entry.acceptedAtMs !== null && entry.readyMs !== null ? entry.acceptedAtMs - entry.readyMs : null;
    entry.wallMs = entry.firstStartMs !== null && entry.lastEndMs !== null ? entry.lastEndMs - entry.firstStartMs : null;
    cards.set(key, entry);
  }
  return [...cards.values()].sort((a, b) => compare(`${a.project}\u0000${a.card}`, `${b.project}\u0000${b.card}`)).map(entry => ({ ...entry, asOfMs: nowMs }));
}

function duration(ms) {
  if (ms === null || ms === undefined) return "?";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function formatFitness(report) {
  const columns = ["provider", "model", "effort", "harness", "taskKind", "difficulty", "machine", "contract", "clockProfile",
    "samples", "pass", "fail", "pending", "pool", "median"];
  const rows = report.rows.map(row => [
    row.provider, row.model, row.effort, row.harness, row.taskKind, row.difficulty, row.machine, row.contract, row.clockProfile,
    String(row.samples), row.passes === null ? "?" : String(row.passes),
    row.failures === null ? "?" : String(row.failures), String(row.pending),
    POOL_SHORT[row.poolLevel] || String(row.poolLevel), duration(row.medianDurationMs),
  ]);
  const widths = columns.map((name, i) => Math.max(name.length, ...rows.map(row => row[i].length)));
  const line = row => row.map((value, i) => value.padEnd(widths[i])).join("  ").trimEnd();
  const out = [
    `fitness: ${report.samples} verified sample(s), ${report.pending} pending, ${report.unboundVerdicts} unbound verdict(s), ${report.excludedInfra} infrastructure failure(s) excluded`,
    line(columns),
    ...rows.map(line),
  ];
  const cardColumns = ["project", "card", "attempts", "tokens", "cycle"];
  const cardRows = (report.cards || []).map(card => [
    card.project, String(card.card), String(card.attempts),
    card.unknownTokens > 0 ? `>${card.cumulativeTokens}` : String(card.cumulativeTokens),
    duration(card.cycleMs),
  ]);
  const cardWidths = cardColumns.map((name, i) => Math.max(name.length, ...cardRows.map(row => row[i].length)));
  const cardLine = row => row.map((value, i) => value.padEnd(cardWidths[i])).join("  ").trimEnd();
  out.push(`card cycle: ${(report.cards || []).length} card(s) — ready to independent acceptance, all attempts costed`);
  out.push(cardLine(cardColumns));
  out.push(...cardRows.map(cardLine));
  return out.join("\n");
}
