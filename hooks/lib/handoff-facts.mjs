// Handoff facts computed from git and the board, never from the model (#13871): the model-written
// summary said 9 unpushed commits when git said 17, because nothing cross-checked it.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DERIVED_NOTE } from "../../lib/state/derive.mjs";
import { asNumber, asRecord, asString } from "../../lib/decode.mjs";
import { busDirFor, isProjectId } from "../../lib/project.mjs";
import { redactKeys } from "../../lib/redact.mjs";

export const PROBE_DEFAULT_TIMEOUT_MS = 5000;
export const PROBE_MAX_TIMEOUT_MS = 20000;
export const PROBE_MAX_LINES = 3;
export const PROBE_MAX_ITEM_CHARS = 500;
export const PROBE_MAX_TOTAL_CHARS = 2000;
const PROBE_MAX_COUNT = 20;
const PROBE_MAX_BUFFER = 256 * 1024;
const PROBE_MAX_REASON_CHARS = 120;

const git = (dir, args) => execFileSync("git", ["-C", dir, ...args],
  { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }).trim();

/** Branch, upstream and unpushed count. `ahead` is null (not 0) when it cannot be known. */
export function gitFacts(projectDir) {
  const out = { branch: "", upstream: "", ahead: null };
  try { out.branch = git(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"]); } catch { return out; }
  try {
    out.upstream = git(projectDir, ["rev-parse", "--abbrev-ref", "@{u}"]);
    out.ahead = Number(git(projectDir, ["rev-list", "--count", "@{u}..HEAD"]));
  } catch { out.upstream = ""; out.ahead = null; }
  return out;
}

const BUCKETS = ["doing", "testing", "blocked", "failed", "todo"];

/** The board from a /catchup read. A failed read says so rather than reading as an empty board. */
export function boardFacts(read) {
  if (!read || !read.ok) return { ok: false, reason: read?.reason || "unreachable", counts: {}, cards: [] };
  const j = read.json || {};
  const cards = [];
  for (const status of BUCKETS) {
    for (const t of Array.isArray(j[status]) ? j[status] : []) {
      cards.push({ id: t.id, title: String(t.title || "").slice(0, 100), status, assignee: t.assignee || "" });
    }
  }
  return { ok: true, reason: "", counts: j.counts || {}, cards: cards.slice(0, 20) };
}

export function handoffProbesPath(projectName, env = process.env) {
  const id = String(projectName || "").trim();
  if (!isProjectId(id)) return "";
  return join(busDirFor(env), "handoff-probes", `${id}.json`);
}

export function readHandoffProbes(projectName, env = process.env) {
  const path = handoffProbesPath(projectName, env);
  if (!path) return [];
  let parsed = null;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch { return []; }
  if (!Array.isArray(parsed) || !parsed.length) return [];
  const probes = [];
  for (const raw of parsed.slice(0, PROBE_MAX_COUNT)) {
    const entry = asRecord(raw);
    if (!entry) continue;
    const name = (asString(entry.name) || "").replace(/[\r\n]+/g, " ").trim();
    if (!name) continue;
    const command = (asString(entry.command) || "").trim();
    const n = asNumber(entry.timeoutMs);
    const timeoutMs = n !== null && Number.isFinite(n) && n > 0
      ? Math.min(Math.max(1, Math.round(n)), PROBE_MAX_TIMEOUT_MS)
      : PROBE_DEFAULT_TIMEOUT_MS;
    probes.push({ name, command, timeoutMs });
  }
  return probes;
}

function firstRedactedLine(text, max = PROBE_MAX_REASON_CHARS) {
  const line = redactKeys(String(text || ""))
    .split(/\r?\n/)
    .map(l => l.trim())
    .find(Boolean) || "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function clipProbeOutput(rawOutput, itemBudget) {
  const allLines = redactKeys(String(rawOutput || ""))
    .split(/\r?\n/)
    .map(l => l.trimEnd())
    .filter(l => l.trim().length > 0);
  const picked = allLines.slice(0, PROBE_MAX_LINES);
  if (!picked.length) return { lines: [], used: 0, truncated: false };
  if (itemBudget <= 0) return { lines: [], used: 0, truncated: true };
  const lines = [];
  let used = 0;
  let truncated = allLines.length > PROBE_MAX_LINES;
  for (const line of picked) {
    const sep = lines.length ? 1 : 0;
    const avail = itemBudget - used - sep;
    if (avail <= 0) { truncated = true; break; }
    if (line.length <= avail) {
      lines.push(line);
      used += sep + line.length;
    } else {
      const keep = Math.max(0, avail - 1);
      lines.push(keep > 0 ? `${line.slice(0, keep)}…` : "…");
      used = itemBudget;
      truncated = true;
      break;
    }
  }
  return { lines, used, truncated };
}

export function runHandoffProbes(projectDir, projectName, env = process.env) {
  const declared = readHandoffProbes(projectName, env);
  if (!declared.length) return [];
  let remaining = PROBE_MAX_TOTAL_CHARS;
  const results = [];
  for (const probe of declared) {
    const name = redactKeys(probe.name);
    if (!probe.command) {
      results.push({ name, ok: false, timedOut: false, exitCode: null, reason: "failed (missing command)", lines: [] });
      continue;
    }
    // A timeout kills the shell process, not grandchildren it started.
    const r = spawnSync("/bin/sh", ["-c", probe.command], {
      cwd: projectDir,
      encoding: "utf8",
      timeout: probe.timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: PROBE_MAX_BUFFER,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (r.error && r.error.code === "ETIMEDOUT") {
      results.push({ name, ok: false, timedOut: true, timeoutMs: probe.timeoutMs, reason: `timed out after ${probe.timeoutMs}ms`, lines: [] });
      continue;
    }
    if (r.error && r.error.code === "ENOBUFS" && r.stdout) {
      const clipped = clipProbeOutput(r.stdout, Math.min(PROBE_MAX_ITEM_CHARS, remaining));
      remaining = Math.max(0, remaining - clipped.used);
      results.push({ name, ok: true, lines: clipped.lines, truncated: true });
      continue;
    }
    if (r.error) {
      const detail = firstRedactedLine(r.error.message || r.error.code || "spawn error");
      results.push({ name, ok: false, timedOut: false, exitCode: null, reason: `failed (${detail})`, lines: [] });
      continue;
    }
    if (r.status !== 0) {
      const detail = firstRedactedLine(r.stderr) || firstRedactedLine(r.stdout);
      const base = r.signal ? `killed by ${r.signal}` : `exit ${r.status ?? "unknown"}`;
      results.push({ name, ok: false, timedOut: false, exitCode: r.status, reason: detail ? `failed (${base}: ${detail})` : `failed (${base})`, lines: [] });
      continue;
    }
    const clipped = clipProbeOutput(r.stdout, Math.min(PROBE_MAX_ITEM_CHARS, remaining));
    remaining = Math.max(0, remaining - clipped.used);
    results.push({ name, ok: true, lines: clipped.lines, truncated: clipped.truncated });
  }
  return results;
}

/** @param {{projectDir: string, projectName: string, hubGet: (path: string) => object, now?: number, env?: NodeJS.ProcessEnv}} a */
export function computeFacts({ projectDir, projectName, hubGet, now = Date.now(), env = process.env }) {
  const gitPart = gitFacts(projectDir);
  let read = null;
  try { read = hubGet(`/catchup?project=${encodeURIComponent(projectName)}`); } catch (e) { read = { ok: false, reason: e?.message }; }
  const facts = { computedAt: new Date(now).toISOString(), ...gitPart, board: boardFacts(read) };
  const probes = runHandoffProbes(projectDir, projectName, env);
  if (probes.length) facts.probes = probes;
  return facts;
}

/** The facts as the successor and the current-state file both read them: plain, labeled as computed. */
export function renderFacts(facts) {
  if (!facts) return "";
  const rows = [`Computed at handoff (${facts.computedAt}) from git and the board, not written by the model.`];
  if (facts.branch) {
    const sync = facts.upstream
      ? `${facts.ahead} commit(s) ahead of ${facts.upstream}, unpushed`
      : "no upstream configured, so the unpushed count is unknown";
    rows.push(`- Branch ${facts.branch}: ${sync}`);
  } else rows.push("- Branch: not a git checkout or git unavailable");
  const b = facts.board || {};
  if (!b.ok) rows.push(`- Board: could not be read at handoff (${b.reason}); read it yourself before trusting any card claim`);
  else {
    const c = b.counts || {};
    rows.push(`- Board: ${BUCKETS.map(s => `${c[s] || 0} ${s}`).join(", ")}`);
    for (const t of b.cards) rows.push(`  - #${t.id} ${t.status}${t.assignee ? ` (${t.assignee})` : ""}: ${t.title}`);
  }
  if (Array.isArray(facts.probes) && facts.probes.length) {
    for (const p of facts.probes) {
      const name = redactKeys(String(p?.name || "probe")).replace(/[\r\n]+/g, " ").trim();
      if (!p?.ok) {
        const why = redactKeys(String(p?.reason || (p?.timedOut ? `timed out after ${p.timeoutMs || PROBE_DEFAULT_TIMEOUT_MS}ms` : "failed")));
        rows.push(`- ${name}: ${why}`);
        continue;
      }
      const lines = Array.isArray(p.lines) ? p.lines.map(l => redactKeys(String(l))) : [];
      if (!lines.length) {
        rows.push(`- ${name}: ${p.truncated ? "(output truncated)" : "(no output)"}`);
      } else {
        rows.push(`- ${name}: ${lines[0]}`);
        for (const line of lines.slice(1)) rows.push(`  ${line}`);
      }
    }
  }
  return rows.join("\n");
}

/** ", turn N" only when the number is a real one: a state derived at handoff carries a placeholder. */
export function stateTurnLabel(state) {
  const turn = state?.cursor?.turn;
  const derived = String(state?.notes || "").startsWith(DERIVED_NOTE);
  return Number.isInteger(turn) && turn > 0 && !derived ? `, turn ${turn}` : "";
}

/** The successor's facts block; the cap warning rides only the claiming session, once per handoff. */
export function handoffFactsBlock(handoff, claimed, clean = (x) => x) {
  if (!handoff?.facts) return "";
  let out = `## Facts computed at handoff (git and board, not model-written)\n${clean(renderFacts(handoff.facts))}\n`;
  if (handoff.currentStatePath) out += `Read first: ${clean(handoff.currentStatePath)}\n`;
  if (claimed && handoff.memoryWarning) out += `${clean(handoff.memoryWarning)}\n`;
  return `${out}\n`;
}
