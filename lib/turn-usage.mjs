// #8234: seat turn rows carried tokens 0 for every CLI that prints no usage line (the opencode
// family, dsh) — a ledger that records that a turn happened, never what it cost. The counts live
// in each provider's OWN session record; read them there, never from stdout.
// Usage shape: { input, output, cacheRead, cacheWrite } — null means "could not read", never 0.
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";

export function usageTotal(u) {
  if (!u) return 0;
  return (u.input || 0) + (u.output || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0);
}

// Absent = the provider did not report this field (0); present but not a non-negative integer =
// a corrupt read, which poisons the whole sum to null.
const field = (v) => {
  if (v === "" || v === null || v === undefined) return 0;
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : null;
};
const blank = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });

// #14663: remotehost carries no sqlite3 binary, so every CLI-spawn read fail-opened to null and glm
// seats reported ~0 tokens while never resuming. node's built-in SQLite is the primary reader now;
// engines promise only node >=18, so the module loads lazily and absence falls back to the CLI.
let nodeSqlite;
function nodeSqliteMod() {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try { nodeSqlite = createRequire(import.meta.url)("node:sqlite"); } catch { nodeSqlite = null; }
  return nodeSqlite;
}

// One sqlite read as rows of raw values (CLI list mode split on "|"), or null — fail-open. An
// injected run pins the CLI path: the default prefers node:sqlite when this node carries it.
// Callers MUST alias their columns (c0, c1, …): node returns row OBJECTS, and JS reorders
// integer-like keys, so an unaliased `SELECT 10, 300` would flip the column order.
export function sqliteRows(dbPath, sql, run = spawnSync) {
  const mod = nodeSqliteMod();
  if (mod && run === spawnSync) {
    let db;
    try { db = new mod.DatabaseSync(dbPath, { readOnly: true }); } catch { return null; }
    try { return db.prepare(sql).all().map(Object.values); }
    catch { return null; }
    finally { try { db.close(); } catch {} }
  }
  let r;
  try { r = run("sqlite3", ["-readonly", dbPath, sql], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }); }
  catch { return null; }
  if (!r || r.error || r.status !== 0) return null;
  return String(r.stdout || "").split("\n").filter((l) => l.trim() !== "").map((l) => l.split("|"));
}

// ---- opencode: per-message usage in opencode.db, message.data JSON on assistant rows ----------
// The reader emits one `input|output|cacheRead|cacheWrite` row per in-window assistant message;
// this parser sums them. No rows at all = unknown, not zero.
export function sumOcRows(text) {
  const rows = String(text || "").split("\n").filter((l) => l.trim() !== "").map((l) => l.split("|"));
  return sumValueRows(rows);
}

function sumValueRows(rows) {
  if (!rows.length) return null;
  const sum = blank();
  for (const cols of rows) {
    if (cols.length !== 4) return null;
    const vals = cols.map(field);
    if (vals.some((v) => v === null)) return null;
    sum.input += vals[0]; sum.output += vals[1]; sum.cacheRead += vals[2]; sum.cacheWrite += vals[3];
  }
  return sum;
}

// The one sqlite read (#14663: node:sqlite first, CLI fallback), fail-open. Window is the turn (a
// resumed session's older messages carry older time_created values and drop out).
export function ocTurnUsage(dbPath, sessionId, sinceMs, untilMs, run = spawnSync) {
  if (!dbPath || !/^ses_[A-Za-z0-9]+$/.test(String(sessionId || ""))) return null;
  if (![sinceMs, untilMs].every(Number.isFinite) || untilMs < sinceMs) return null;
  const q = `SELECT json_extract(data,'$.tokens.input') AS c0, json_extract(data,'$.tokens.output') AS c1,`
    + ` json_extract(data,'$.tokens.cache.read') AS c2, json_extract(data,'$.tokens.cache.write') AS c3`
    + ` FROM message WHERE session_id='${String(sessionId).replaceAll("'", "''")}'`
    + ` AND json_extract(data,'$.role')='assistant'`
    + ` AND time_created>=${Math.floor(sinceMs)} AND time_created<=${Math.ceil(untilMs)};`;
  const rows = sqliteRows(dbPath, q, run);
  if (!rows) return null;
  return sumValueRows(rows);
}

// #6154/#14663: the newest opencode session id recorded for a worktree — the resume pin AND the
// session the usage read sums. Directory spellings are the runner's cwd plus its realpath.
export function ocSessionId(dbPath, dirs) {
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter((d) => String(d || "").trim() !== "")
    .map((d) => `'${String(d).replaceAll("'", "''")}'`).join(", ");
  if (!dbPath || !list) return "";
  const rows = sqliteRows(dbPath, `SELECT id FROM session WHERE directory IN (${list}) ORDER BY time_updated DESC LIMIT 1;`);
  const id = rows && rows.length ? String(rows[0][0]).trim() : "";
  return /^ses_[A-Za-z0-9]+$/.test(id) ? id : "";
}

// ---- dsh: usage rides assistant/message events in session.jsonl.zstd ---------------------------
const USAGE_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];
// dsh logs every step's usage TWICE (assistant/chunk and assistant/message carry the same
// numbers), so only the assistant/message copy counts — the chunk copy would bill double. The
// session's own turn counter is unrelated to the runner's, so the time window is the only filter.
export function dshUsageFromEvent(ev) {
  const u = ev && ev.type === "assistant/message" && ev.data ? ev.data.usage : null;
  // A usage RECORD carries at least one of the four counts; anything else (null, an array, a
  // bare number from a mangled log) is not one and drops out.
  if (!u || !USAGE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(u, k))) return null;
  const g = (k) => { const n = Number(u[k]); return Number.isFinite(n) && n >= 0 ? n : 0; };
  return { input: g("inputTokens"), output: g("outputTokens"), cacheRead: g("cacheReadTokens"), cacheWrite: g("cacheWriteTokens") };
}

export function sumDshLog(text, sinceMs, untilMs) {
  let sum = null;
  for (const line of String(text || "").split("\n")) {
    const s = line.trim();
    if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    const t = Number(ev.time);
    if (!Number.isFinite(t) || t < sinceMs || t > untilMs) continue;
    const u = dshUsageFromEvent(ev);
    if (!u) continue;
    if (!sum) sum = blank();
    sum.input += u.input; sum.output += u.output; sum.cacheRead += u.cacheRead; sum.cacheWrite += u.cacheWrite;
  }
  return sum;
}

// dsh names a session dir after the cwd it ran in, "/" spelled "-" and a trailing "/" added
// before the wrap: /a/b/dsh -> --a-b-dsh-- (observed on live ~/.dsh/sessions dirs).
export const dshSessionDirName = (cwd) => `-${String(cwd + "/").replaceAll("/", "-")}-`;

// Whether dsh resumed or started fresh is its own business, so scan every session log for this
// cwd and keep only in-window events. A log last written before the window opened can hold none.
export function dshTurnUsage(sessionsRoot, cwd, sinceMs, untilMs, run = spawnSync) {
  if (!sessionsRoot || !cwd || ![sinceMs, untilMs].every(Number.isFinite) || untilMs < sinceMs) return null;
  const dir = join(sessionsRoot, dshSessionDirName(cwd));
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  const sum = blank();
  let found = false;
  for (const name of names) {
    if (!name.startsWith("session-")) continue;
    const f = join(dir, name, "session.jsonl.zstd");
    let mtime;
    try { mtime = statSync(f).mtimeMs; } catch { continue; }
    if (mtime < sinceMs) continue;
    let r;
    try { r = run("zstd", ["-dc", f], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000, maxBuffer: 64 * 1024 * 1024 }); }
    catch { continue; }
    if (!r || r.status !== 0) continue;
    const s = sumDshLog(r.stdout, sinceMs, untilMs);
    if (!s) continue;
    found = true;
    sum.input += s.input; sum.output += s.output; sum.cacheRead += s.cacheRead; sum.cacheWrite += s.cacheWrite;
  }
  return found ? sum : null;
}

// ---- #11855: the LAST step's processed input, read from each harness's own session record ----
// null = no readable record; the card context cap never trips blind.

// Processed input a step re-read: fresh input + cache read + cache write.
export const processedInput = (u) => (u ? (u.input || 0) + (u.cacheRead || 0) + (u.cacheWrite || 0) : 0);

const readdirMaybe = (d) => { try { return readdirSync(d); } catch { return []; } };
const inWindow = (t, sinceMs) => Number.isFinite(t) && t >= sinceMs;
const realOr = (p) => { try { return realpathSync(p); } catch { return String(p || ""); } };

// Last `maxBytes` of a file as lines (a cut first line dropped): usage rows sit at the end.
function tailLines(path, maxBytes = 262144) {
  let fd;
  try { fd = openSync(path, "r"); } catch { return []; }
  try {
    const size = statSync(path).size;
    const off = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(Math.min(size, maxBytes));
    readSync(fd, buf, 0, buf.length, off);
    const lines = buf.toString("utf8").split("\n");
    if (off > 0) lines.shift();
    return lines;
  } catch { return []; }
  finally { try { closeSync(fd); } catch {} }
}

// codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, local-date dirs. A resumed session keeps
// appending to its ORIGINAL file, so the last `lookbackDays` of dirs are scanned, and the file is
// matched to the seat by the session_meta record's cwd. input_tokens already includes the cached
// part, so it is split to keep processedInput from counting the cache twice.
export function codexRolloutCwd(file) {
  let fd;
  try { fd = openSync(file, "r"); } catch { return null; }
  try {
    const buf = Buffer.alloc(8192);
    const m = buf.toString("utf8", 0, readSync(fd, buf, 0, 8192, 0)).match(/^\{"timestamp":"[^"]*"[^\n]*?"type":"session_meta"[^\n]*?"cwd":("(?:[^"\\]|\\.)*")/);
    return m ? JSON.parse(m[1]) : null;
  } catch { return null; }
  finally { try { closeSync(fd); } catch {} }
}
function codexRolloutFor(sessionsRoot, sinceMs, cwd, { nowMs = Date.now(), lookbackDays = 14, sessionId = "" } = {}) {
  if (!sessionsRoot || !cwd || !Number.isFinite(sinceMs)) return null;
  const want = realOr(cwd), pad = (n) => String(n).padStart(2, "0");
  let newest = null;
  for (let i = -1; i < lookbackDays; i++) {
    const day = new Date(nowMs - i * 86400000);
    const dir = join(sessionsRoot, String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));
    for (const n of readdirMaybe(dir)) {
      if (!n.startsWith("rollout-") || !n.endsWith(".jsonl")) continue;
      if (sessionId && !n.endsWith(`-${sessionId}.jsonl`)) continue;
      const f = join(dir, n);
      let mt; try { mt = statSync(f).mtimeMs; } catch { continue; }
      if (mt < sinceMs || (newest && mt <= newest.mt)) continue;
      const c = codexRolloutCwd(f);
      if (c && realOr(c) === want) newest = { f, mt };
    }
  }
  return newest?.f || null;
}

export function codexStepInput(sessionsRoot, sinceMs, cwd, options = {}) {
  const file = codexRolloutFor(sessionsRoot, sinceMs, cwd, options);
  if (!file) return null;
  let last = null;
  for (const line of tailLines(file)) {
    const s = line.trim(); if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    if (ev?.payload?.type !== "token_count") continue;
    if (!inWindow(Date.parse(ev.timestamp || ""), sinceMs)) continue;
    const u = ev.payload?.info?.last_token_usage;
    if (u) last = u;
  }
  if (!last) return null;
  return codexUsageRecord(last);
}

function codexUsageRecord(last) {
  if (!last || Array.isArray(last)) return null;
  if (!["input_tokens", "cached_input_tokens", "output_tokens"].some(k => Object.prototype.hasOwnProperty.call(last, k))) return null;
  const inp = field(last.input_tokens), cached = field(last.cached_input_tokens), out = field(last.output_tokens);
  if (inp === null || cached === null || out === null) return null;
  return { input: Math.max(0, inp - cached), output: out, cacheRead: cached, cacheWrite: 0 };
}

const CODEX_ROLLOUT_TAIL = 16 * 1024 * 1024;
export function codexTurnUsage(sessionsRoot, sid, cwd, sinceMs, untilMs, options = {}) {
  if (!sessionsRoot || !sid || ![sinceMs, untilMs].every(Number.isFinite) || untilMs < sinceMs) return null;
  const file = codexRolloutFor(sessionsRoot, sinceMs, cwd, { nowMs: untilMs, ...options, sessionId: sid });
  if (!file) return null;
  let sum = null;
  for (const line of tailLines(file, CODEX_ROLLOUT_TAIL)) {
    const s = line.trim(); if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    if (ev?.payload?.type !== "token_count") continue;
    const t = Date.parse(ev.timestamp || "");
    if (!Number.isFinite(t) || t < sinceMs || t > untilMs) continue;
    const u = codexUsageRecord(ev.payload?.info?.last_token_usage);
    if (!u) continue;
    if (!sum) sum = blank();
    sum.input += u.input; sum.output += u.output; sum.cacheRead += u.cacheRead; sum.cacheWrite += u.cacheWrite;
  }
  return sum;
}

export function codexTurnModel(sessionsRoot, sinceMs, cwd, options = {}) {
  const file = codexRolloutFor(sessionsRoot, sinceMs, cwd, options);
  if (!file) return null;
  let model = null;
  for (const line of tailLines(file)) {
    const s = line.trim(); if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    if (ev?.type !== "turn_context" || !inWindow(Date.parse(ev.timestamp || ""), sinceMs)) continue;
    const value = String(ev.payload?.model || "").trim();
    if (value) model = value;
  }
  return model;
}

// kimi: ~/.kimi-code/sessions/<wd>/<sid>/agents/main/wire.jsonl, found by the runner's sid (the
// printed `kimi -r <sid>` id) so a sibling seat's wire is never read. One usage.record per step.
// The tail for a TURN sum must be generous: usage records interleave with giant tool-result lines.
const KIMI_WIRE_TAIL = 16 * 1024 * 1024;
function kimiWireFile(sessionsRoot, sid, sinceMs) {
  if (!sessionsRoot || !sid || !Number.isFinite(sinceMs)) return null;
  for (const wd of readdirMaybe(sessionsRoot)) {
    const file = join(sessionsRoot, wd, String(sid), "agents", "main", "wire.jsonl");
    try { if (statSync(file).isFile()) return file; } catch {}
  }
  return null;
}

// kimi's own field names onto the canonical shape; null when any count is corrupt.
function kimiUsageRecord(u) {
  const inp = field(u.inputOther), cr = field(u.inputCacheRead),
    cw = field(u.inputCacheCreation), out = field(u.output);
  if ([inp, cr, cw, out].some(v => v === null)) return null;
  return { input: inp, output: out, cacheRead: cr, cacheWrite: cw };
}

export function kimiStepInput(sessionsRoot, sid, sinceMs) {
  const file = kimiWireFile(sessionsRoot, sid, sinceMs);
  if (!file) return null;
  let last = null;
  for (const line of tailLines(file)) {
    const s = line.trim(); if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    if (ev?.type !== "usage.record" || !ev.usage) continue;
    if (!inWindow(Number(ev.time), sinceMs)) continue;
    last = ev.usage;
  }
  return last ? kimiUsageRecord(last) : null;
}

// #14663: what a whole kimi turn cost — the same usage.record events the cap reads, one per step,
// summed over the turn's window. usage lines never ride kimi's stdout, so without this the ledger
// billed the seat ~0. Null (no records) leaves the stdout paths standing — never 0 ("free").
export function kimiTurnUsage(sessionsRoot, sid, sinceMs, untilMs) {
  if (!sessionsRoot || !sid || ![sinceMs, untilMs].every(Number.isFinite) || untilMs < sinceMs) return null;
  const file = kimiWireFile(sessionsRoot, sid, sinceMs);
  if (!file) return null;
  let sum = null;
  for (const line of tailLines(file, KIMI_WIRE_TAIL)) {
    const s = line.trim(); if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    if (ev?.type !== "usage.record" || !ev.usage) continue;
    const t = Number(ev.time);
    if (!Number.isFinite(t) || t < sinceMs || t > untilMs) continue;
    const u = kimiUsageRecord(ev.usage);
    if (!u) continue;
    if (!sum) sum = blank();
    sum.input += u.input; sum.output += u.output; sum.cacheRead += u.cacheRead; sum.cacheWrite += u.cacheWrite;
  }
  return sum;
}

export function kimiTurnModel(sessionsRoot, sid, sinceMs) {
  const file = kimiWireFile(sessionsRoot, sid, sinceMs);
  if (!file) return null;
  let model = null;
  for (const line of tailLines(file)) {
    const s = line.trim(); if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    if (ev?.type !== "usage.record" || !inWindow(Number(ev.time), sinceMs)) continue;
    const value = String(ev.model || "").trim();
    if (value) model = value;
  }
  return model;
}

// #15489: a turn that dies before kimi prints its resume hint leaves the runner with no sid (or a
// stale one), so the error sits in the NEWEST session of the seat's own workdir. kimi names that
// dir wd_<basename>_<sha256(cwd)[0:12]>; one worktree per seat keeps a sibling's wire out.
export function kimiWorkdirWires(sessionsRoot, cwd, sinceMs) {
  if (!sessionsRoot || !cwd || !Number.isFinite(sinceMs)) return [];
  const suffix = `_${createHash("sha256").update(String(cwd)).digest("hex").slice(0, 12)}`;
  const wires = [];
  for (const wd of readdirMaybe(sessionsRoot)) {
    if (!wd.endsWith(suffix)) continue;
    for (const session of readdirMaybe(join(sessionsRoot, wd))) {
      const file = join(sessionsRoot, wd, session, "agents", "main", "wire.jsonl");
      try {
        const mtime = statSync(file).mtimeMs;
        if (mtime >= sinceMs) wires.push({ file, mtime });
      } catch {}
    }
  }
  return wires.sort((a, b) => b.mtime - a.mtime).map(w => w.file);
}

function failedTurnEnd(file, sinceMs, untilMs) {
  let last = null;
  for (const line of tailLines(file)) {
    let ev; try { ev = JSON.parse(line); } catch { continue; }
    if (ev?.type !== "turn.ended" || !Number.isFinite(ev.time) || ev.time < sinceMs || ev.time > untilMs) continue;
    last = ev;
  }
  return last?.reason === "failed" && last.error ? last : null;
}

// Kimi's generic failure banner omits the provider error stored in turn.ended (#14525).
export function kimiTurnError(sessionsRoot, sid, sinceMs, untilMs, cwd = "") {
  if (![sinceMs, untilMs].every(Number.isFinite) || untilMs < sinceMs) return null;
  const own = kimiWireFile(sessionsRoot, sid, sinceMs);
  // The sid's own wire first; only when it holds no failed turn in the window, the workdir's newest.
  const last = (own && failedTurnEnd(own, sinceMs, untilMs))
    || kimiWorkdirWires(sessionsRoot, cwd, sinceMs).slice(0, 1).map(file => failedTurnEnd(file, sinceMs, untilMs))[0]
    || null;
  if (!last) return null;
  const error = last.error;
  return [error.name, error.code, error.details?.statusCode, error.message]
    // SAFETY: wire JSON is external; only scalar error fields are classification evidence.
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    .filter(value => typeof value === "string" || typeof value === "number").join(": ") || null;
}

// Claude's JSON result (a single envelope or the last result in stream-json) is the turn total.
// Assistant events are deliberately ignored: their per-step counts would double-count the result.
export function claudeTurnUsage(stream) {
  const raw = String(stream || "").trim();
  if (!raw) return null;
  const events = [];
  try { events.push(JSON.parse(raw)); } catch {
    for (const line of raw.split("\n")) {
      try { events.push(JSON.parse(line)); } catch {}
    }
  }
  const result = events.filter(ev => ev?.type === "result").at(-1);
  const u = result?.usage;
  const keys = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
  if (!u || Array.isArray(u) || !keys.some(k => Object.prototype.hasOwnProperty.call(u, k))) return null;
  const inp = field(u.input_tokens), out = field(u.output_tokens),
    cr = field(u.cache_read_input_tokens), cw = field(u.cache_creation_input_tokens);
  if ([inp, out, cr, cw].some(v => v === null)) return null;
  return { input: inp, output: out, cacheRead: cr, cacheWrite: cw };
}

// claude: ~/.claude/projects/<cwd-slug>/*.jsonl (claudeTranscriptDir names the seat's dir), the
// newest transcript touched in the window; assistant rows carry message.usage. Subagent rows
// (isSidechain) are skipped. A 1MB tail, since an assistant line can carry long text.
function claudeTranscriptFor(transcriptDir, sinceMs) {
  if (!transcriptDir || !Number.isFinite(sinceMs)) return null;
  let newest = null;
  for (const n of readdirMaybe(transcriptDir)) {
    if (!n.endsWith(".jsonl")) continue;
    const f = join(transcriptDir, n);
    let mt; try { mt = statSync(f).mtimeMs; } catch { continue; }
    if (mt < sinceMs) continue;
    if (!newest || mt > newest.mt) newest = { f, mt };
  }
  return newest?.f || null;
}

export function claudeStepInput(transcriptDir, sinceMs) {
  const file = claudeTranscriptFor(transcriptDir, sinceMs);
  if (!file) return null;
  let last = null;
  for (const line of tailLines(file, 1048576)) {
    const s = line.trim(); if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    if (ev?.type !== "assistant" || ev.isSidechain) continue;
    const u = ev.message?.usage;
    if (!u) continue;
    if (!inWindow(Date.parse(ev.timestamp || ""), sinceMs)) continue;
    last = u;
  }
  if (!last) return null;
  const inp = field(last.input_tokens), cr = field(last.cache_read_input_tokens),
    cw = field(last.cache_creation_input_tokens), out = field(last.output_tokens);
  if ([inp, cr, cw, out].some(v => v === null)) return null;
  return { input: inp, output: out, cacheRead: cr, cacheWrite: cw };
}

export function claudeTurnModel(transcriptDir, sinceMs) {
  const file = claudeTranscriptFor(transcriptDir, sinceMs);
  if (!file) return null;
  let model = null;
  for (const line of tailLines(file, 1048576)) {
    const s = line.trim(); if (!s) continue;
    let ev; try { ev = JSON.parse(s); } catch { continue; }
    if (ev?.type !== "assistant" || ev.isSidechain || !inWindow(Date.parse(ev.timestamp || ""), sinceMs)) continue;
    const value = String(ev.message?.model || "").trim();
    if (value) model = value;
  }
  return model;
}
