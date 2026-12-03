const INFRA_REASONS = new Set([
  "auth", "backend-error", "cut-signal", "exhausted", "killed", "missing-cli",
  "permission-rejected", "provider-rejected",
]);
const INFRA_OUTCOMES = new Set(["cut", "stalled"]);
const SUCCESS_OUTCOMES = new Set(["asked", "blocked", "completed"]);
const BOUNCE_OUTCOMES = new Set(["empty", "no-delivery"]);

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

export function aggregateFitness(attempts) {
  const groups = new Map();
  let excludedInfra = 0;
  for (const attempt of Array.isArray(attempts) ? attempts : []) {
    if (!attempt || attempt.infraFailure === true || attempt.infra_failure === true) {
      if (attempt) excludedInfra++;
      continue;
    }
    const row = {
      provider: String(attempt.provider || providerForModel(attempt.harness, attempt.model)),
      model: String(attempt.model || "unknown"),
      effort: String(attempt.effort || "unknown"),
      harness: String(attempt.harness || "unknown"),
      taskKind: String(attempt.taskKind || attempt.task_kind || "unknown"),
      difficulty: String(attempt.difficulty || "unknown"),
      machine: String(attempt.machine || "unknown"),
    };
    const key = JSON.stringify(Object.values(row));
    const group = groups.get(key) || { ...row, samples: 0, successes: 0, bounces: 0, durations: [], tokens: [] };
    group.samples++;
    if (SUCCESS_OUTCOMES.has(attempt.outcome)) group.successes++;
    if (BOUNCE_OUTCOMES.has(attempt.outcome)) group.bounces++;
    const start = timeMs(attempt.start), end = timeMs(attempt.end);
    if (start !== null && end !== null && end >= start) group.durations.push(end - start);
    if (Number.isFinite(attempt.tokens) && attempt.tokens >= 0) group.tokens.push(attempt.tokens);
    groups.set(key, group);
  }
  const rows = [...groups.values()].map(group => ({
    provider: group.provider, model: group.model, effort: group.effort, harness: group.harness,
    taskKind: group.taskKind, difficulty: group.difficulty, machine: group.machine,
    samples: group.samples,
    successRate: rounded(group.successes / group.samples),
    bounceRate: rounded(group.bounces / group.samples),
    medianDurationMs: median(group.durations),
    medianTokens: median(group.tokens),
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)) || 0);
  return { attempts: Array.isArray(attempts) ? attempts.length : 0, samples: rows.reduce((n, row) => n + row.samples, 0), excludedInfra, rows };
}

function duration(ms) {
  if (ms === null) return "?";
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

export function formatFitness(report) {
  const columns = ["provider", "model", "effort", "harness", "taskKind", "difficulty", "machine", "samples", "success", "bounce", "median"];
  const rows = report.rows.map(row => [
    row.provider, row.model, row.effort, row.harness, row.taskKind, row.difficulty, row.machine,
    String(row.samples), `${Math.round(row.successRate * 100)}%`, `${Math.round(row.bounceRate * 100)}%`, duration(row.medianDurationMs),
  ]);
  const widths = columns.map((name, i) => Math.max(name.length, ...rows.map(row => row[i].length)));
  const line = row => row.map((value, i) => value.padEnd(widths[i])).join("  ").trimEnd();
  return [
    `fitness: ${report.samples} quality sample(s), ${report.excludedInfra} infrastructure failure(s) excluded`,
    line(columns),
    ...rows.map(line),
  ].join("\n");
}
