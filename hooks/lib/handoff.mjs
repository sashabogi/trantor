// trantor handoff core — shared by the PreCompact hook (at the wall) and the PostToolUse heartbeat
// (early warning): reads live context occupancy, builds a whole-session summary, writes the record,
// spawns a fresh same-agent session. PreCompact cannot stop compaction, so continuing with a full
// window means a NEW session; both paths share a per-session guard so nothing is written or spawned twice.
import { readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, openSync, readSync, fstatSync, closeSync, rmSync } from "node:fs";
import { join, basename, dirname, sep, resolve } from "node:path";
import { homedir, hostname } from "node:os";
import { execSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { asString, asRecord } from "../../lib/decode.mjs";
import { deriveSubagentManifest } from "../../lib/subagent-manifest.mjs";
import { signedPost, loadIdentity } from "./api.mjs";
// #7037: signedHeaders is SYNCHRONOUS, which is why this path can sign at all — see hubCallSync.
import { signedHeaders } from "../../lib/signed-fetch.mjs";
import { loadAutonomy, resolveAutonomy } from "../../lib/autonomy.mjs";
import { resolveProject, orchSessionsPath, hostId, resolveHub } from "../../lib/project.mjs";
// #13875: the ONE slug for ~/.claude/projects/<slug>/memory — Claude Code replaces every
// non-alphanumeric character, and memoryDirectory is the copy of that rule this repo shares.
import { memoryDirectory } from "../../lib/memory-pins.mjs";
// Trantor State (TDD §4.5). Dark behind TRANTOR_STATE_HANDOFF: these are imported unconditionally
// because they are pure modules with no side effects at load, and a lazy import would make
// attachState async on a path that is deliberately synchronous.
import { statePath, readState } from "../../lib/state/store.mjs";
import { stateError } from "../../lib/state/schema.mjs";
import { resolveStateFlags, stateFeatureOn } from "../../lib/state/flags.mjs";
import { deriveState } from "../../lib/state/derive.mjs";
import { computeFacts } from "./handoff-facts.mjs";
import { applyCurrentState } from "./current-state.mjs";
import { claudeContextWindow } from "../../lib/claude-context-window.mjs";

// Writer and reader MUST resolve the same directory — see lib/project.mjs busDir(). This used to
// honour only RELAY_DATA_DIR while the reader honoured neither override.
export const HANDOFF_DIR = join(process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus"), "handoffs");
const HERE = dirname(fileURLToPath(import.meta.url));

export function readConfig() {
  try {
    const cfg = join(homedir(), ".agent-bus", "config.json");
    return existsSync(cfg) ? JSON.parse(readFileSync(cfg, "utf8")) : {};
  } catch { return {}; }
}

// #14854: the hub is the PROJECT's pinned hub (config.hubs[project]), resolved by the one shared
// resolver. This used to be `relayUrl(conf)` called with a project string, so it never saw the pin
// and every handoff call went to the retired loopback hub.
export function relayUrl(project) {
  return resolveHub(project);
}

// ---- context occupancy ------------------------------------------------------
// Read only the tail of the (potentially huge, append-only) transcript and find
// the most recent assistant turn's usage. Current context tokens ≈ input +
// cache_read + cache_creation (the cached prompt IS part of the window).

// CC 2.1.300 also writes each API request's system prompt and tools into the transcript: huge rows
// with no usage. A long row is parsed only if it names "usage" or the compaction marker.
const BIG_ROW_BYTES = 64 * 1024;
const TAIL_BYTES_STEPS = [1_500_000, 6_000_000];   // a tail full of request rows widens once

function tailText(transcriptPath, want) {
  let fd;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    const tail = Math.min(size, want);
    const b = Buffer.alloc(tail);
    readSync(fd, b, 0, tail, size - tail);
    return { text: b.toString("utf8"), whole: tail >= size };
  } catch { return null; } finally { if (fd !== undefined) { try { closeSync(fd); } catch {} } }
}

function usageRows(text) {
  const rows = [];
  let model = "";
  for (const line of text.split("\n")) {
    if (!line) continue;
    if (line.length > BIG_ROW_BYTES && !line.includes("\"usage\"") && !line.includes("compact_boundary")) continue;
    let r; try { r = JSON.parse(line); } catch { continue; }
    if (r?.type === "system" && r?.subtype === "compact_boundary") { rows.push("compact"); continue; }
    const u = r?.message?.usage;
    if (r?.type !== "assistant" || !u) continue;
    const tokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
    if (tokens <= 0) continue;
    rows.push(tokens);
    model = r.message.model || model;
  }
  return { rows, model };
}

export function contextUsage(transcriptPath, conf = readConfig(), options = {}) {
  if (!transcriptPath || !existsSync(transcriptPath)) return null;
  let found = { rows: [], model: "" };
  for (const want of TAIL_BYTES_STEPS) {
    const t = tailText(transcriptPath, want);
    if (!t) return null;
    found = usageRows(t.text);
    if (found.rows.length || t.whole) break;
  }
  const { rows, model } = found;
  const tokens = guardContextTokens(rows);
  if (tokens == null) return null;
  // Measured against handoffWindow so warnFrac of it lands before CC compacts (#15759).
  const window = claudeContextWindow(model, conf, options).handoffWindow;
  return { tokens, window, frac: window ? tokens / window : null, model };
}

// The #5572 poison guard, the SAME rule from the SAME fixture manifest as the desktop ContextGuard so
// banner and heartbeat agree: a lone collapsed row is an artifact, five sustained low rows are reality.
export function guardContextTokens(rows) {
  let max = 0;
  const recent = [];
  for (const t of rows) {
    // a compaction starts the session over: readings before it say nothing about the window now
    if (t === "compact") { max = 0; recent.length = 0; continue; }
    if (!t || t <= 0) continue;
    recent.push(t);
    if (recent.length > 5) recent.shift();
    if (t > max) max = t;
  }
  if (!recent.length) return null;
  const last = recent[recent.length - 1];
  const floor = max * 0.4;
  if (last >= floor) return last;
  if (recent.length === 5 && recent.every(r => r < floor)) return last;
  return Math.max(...recent);
}

// #15759: handoff must fit inside Claude Code's effective auto-compact window.
export function resolveWindow(model = "", conf = readConfig(), options = {}) {
  return claudeContextWindow(model, conf, options).window;
}

export function warnFrac(conf = readConfig()) {
  const f = Number(process.env.RELAY_CONTEXT_WARN_FRAC || conf.contextWarnFrac || 0.90);
  return f > 0 && f < 1 ? Math.min(f, 0.90) : 0.90; // leave runway before CC compacts near 92%
}

// ---- per-session guard (shared by both paths) -------------------------------
// One handoff+spawn per context window. Re-arms after a compaction resets the
// context (tokens drop well below where we fired).
function guardPath(sessionId) {
  const safe = String(sessionId || "nosession").replace(/[^A-Za-z0-9_.-]/g, "_");
  return join(homedir(), ".agent-bus", `handoff-fired-${safe}.json`);
}
export function alreadyHandedOff(sessionId, curTokens = 0) {
  try {
    const p = guardPath(sessionId);
    if (!existsSync(p)) return false;
    const g = JSON.parse(readFileSync(p, "utf8"));
    // Re-arm if context clearly reset (e.g. after a compaction) — well below the fire point.
    if (curTokens && g.atTokens && curTokens < g.atTokens * 0.7) return false;
    return true;
  } catch { return false; }
}
export function markHandedOff(sessionId, curTokens = 0) {
  try {
    if (!existsSync(dirname(guardPath(sessionId)))) mkdirSync(dirname(guardPath(sessionId)), { recursive: true });
    writeFileSync(guardPath(sessionId), JSON.stringify({ at: nowSec(), atTokens: curTokens || 0 }));
  } catch {}
}

function nowSec() { try { return Number(execSync("date +%s", { encoding: "utf8" }).trim()) || 0; } catch { return 0; } }

// ---- in-flight guard: subagentsActive() — a sub-agent transcript written within `withinMs` means
// real agent work is running, and the auto baton-pass DEFERS. Best-effort; false on any error.
// ---- ARMING: the heartbeat runs mid-turn, so the threshold ARMS and the Stop hook FIRES at the
// turn boundary. One resolver for the marker path, shared by both hooks, so they cannot disagree.
export function armPath(sessionId) {
  const safe = String(sessionId || "s").replace(/[^A-Za-z0-9_.-]/g, "_");
  return join(process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus"), `handoff-armed-${safe}.json`);
}
// The hard cap on an arm (#6528): a session that never reaches a Stop must still hand off —
// the heartbeat fires at the next tool boundary once the arm is this old. One source for the
// number, because the CLI (bin/baton.mjs) prints it in its armed message and the heartbeat
// enforces it; two copies would drift and the printed promise would be a lie.
export function armMaxMs() {
  const n = Number(process.env.TRANTOR_BATON_ARM_MAX_MS);
  return Number.isFinite(n) && n > 0 ? n : 15 * 60 * 1000;
}
export function armBaton(sessionId, payload) {
  try {
    // Re-arming must NOT refresh the timestamp (#6528): the banner can re-fire the request
    // every few seconds, and a slid-forward ts would starve the hard cap forever — an arm
    // that is always brand-new never ages into the heartbeat's fire-anyway backstop. The
    // FIRST arm's ts is the arm's age; later writes only refresh the payload.
    const prior = readArm(sessionId);
    const ts = prior?.ts || Date.now();
    // What the agent has been told belongs to the arm too, or every re-fire would tell it again.
    writeFileSync(armPath(sessionId), JSON.stringify({ ts, ...(prior?.told ? { told: prior.told } : {}), ...payload }));
    return true;
  } catch { return false; }
}
export function readArm(sessionId) {
  try { const p = armPath(sessionId); if (!existsSync(p)) return null; return JSON.parse(readFileSync(p, "utf8")); } catch { return null; }
}
// The app arms from outside the session, where nobody can tell the agent. So the arm records what it
// has been told, and the heartbeat says what is missing: once when armed, once more close to the wall.
export function noticeDue(armed, frac) {
  if (!armed) return "";
  if (!armed.told) return "armed";
  return armed.told === "armed" && frac >= LAST_NOTICE_FRAC ? "last" : "";
}
export const LAST_NOTICE_FRAC = 0.94;   // Claude Code compacts at about 97%
export function clearArm(sessionId) {
  try { rmSync(armPath(sessionId), { force: true }); } catch {}
}

export function subagentsActive(transcriptPath, withinMs = 90_000) {
  try {
    if (!transcriptPath) return false;
    const sub = join(dirname(transcriptPath), basename(transcriptPath).replace(/\.jsonl$/i, ""), "subagents");
    if (!existsSync(sub)) return false;
    const cutoff = Date.now() - withinMs;
    const stack = [sub];
    while (stack.length) {
      const d = stack.pop();
      let entries; try { entries = readdirSync(d, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const p = join(d, e.name);
        if (e.isDirectory()) { stack.push(p); continue; }
        if (!/^agent-.*\.jsonl$/i.test(e.name)) continue;
        try { if (statSync(p).mtimeMs >= cutoff) return true; } catch {}
      }
    }
    return false;
  } catch { return false; }
}

// ---- #6528: THE ONE GATE — is this session's turn still in flight? Two signals the session already
// writes: subagentsActive() (a wide window only ever DEFERS, the safe direction) and the transcript
// TAIL (only a text-only assistant row reads as idle). Every path that can write+spawn a handoff asks
// this first; only an operator's typed command or the --force hard-cap leg may bypass it.
const TAIL_BYTES = 262_144;
function transcriptTailRows(transcriptPath) {
  const fd = openSync(transcriptPath, "r");
  try {
    const size = fstatSync(fd).size;
    const want = Math.min(size, TAIL_BYTES);
    const b = Buffer.alloc(want);
    readSync(fd, b, 0, want, size - want);
    // Drop the first (possibly partial) line, then parse what follows.
    return b.toString("utf8").split("\n").slice(1).filter(Boolean);
  } finally { closeSync(fd); }
}
export function lastRowMidTurn(transcriptPath) {
  try {
    if (!transcriptPath || !existsSync(transcriptPath)) return false;
    const rows = transcriptTailRows(transcriptPath);
    for (let i = rows.length - 1; i >= 0; i--) {
      let r; try { r = JSON.parse(rows[i]); } catch { continue; }
      if (r?.type !== "assistant" && r?.type !== "user") continue;   // metadata rows say nothing
      const c = r?.message?.content;
      if (r.type === "assistant") {
        const blocks = Array.isArray(c) ? c : [];
        const calls = blocks.filter(b => b?.type === "tool_use");
        // #6668: a session parked in a LONE relay_wait is at its boundary. The wait is not work
        // in flight — everything the turn did is already on disk, and the tool returns only when
        // the bus speaks. Reading it as mid-turn armed the baton for the 17-minute boundary wait
        // on a turn that never ends on its own; the pre-kill idle gate's deadline is what ends it.
        if (calls.length && calls.every(isRelayWaitCall)) return false;
        if (calls.length) return true;                               // a result is still owed
        return false;                                                // text-only → turn said its piece
      }
      // #6528 follow-up: a trailing user row of ANY kind means in flight; Claude Code does not flush
      // the assistant turn until it ends, so the assistant row's absence is not idle evidence.
      return true;
    }
    return false;
  } catch { return false; }
}
export function turnInFlight(transcriptPath) {
  return subagentsActive(transcriptPath) || lastRowMidTurn(transcriptPath);
}
// The relay MCP's wait tool, by any server prefix (mcp__plugin_trantor_relay__relay_wait,
// mcp__trantor__relay_wait, a bare relay_wait in a fixture).
function isRelayWaitCall(block) {
  return /(^|__)relay_wait$/.test(String(block?.name || ""));
}

// ---- does the transcript's session still have a process? (#6668) ------------------------------
// Claude Code registers live sessions in ~/.claude/sessions/<pid>.json; a session with no live process
// IS at its boundary. "live": this session's pid answers kill -0. "dead": another LIVE entry exists and
// none names this session (an old Claude Code without the registry never forces a write). "unknown": say nothing.
export function sessionProcessState(sessionId, { home = homedir() } = {}) {
  if (!sessionId) return "unknown";
  let files;
  try { files = readdirSync(join(home, ".claude", "sessions")).filter(f => f.endsWith(".json")); } catch { return "unknown"; }
  let anyLive = false;
  for (const f of files) {
    let entry;
    try { entry = JSON.parse(readFileSync(join(home, ".claude", "sessions", f), "utf8")); } catch { continue; }
    const pid = Number(entry?.pid) || Number(basename(f, ".json")) || 0;
    if (!(pid > 0) || !pidAlive(pid)) continue;
    anyLive = true;
    if (String(entry?.sessionId || "") === sessionId) return "live";
  }
  return anyLive ? "dead" : "unknown";
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

// ---- whole-session summary --------------------------------------------------
function collectTurns(transcriptPath) {
  const rows = readFileSync(transcriptPath, "utf8").split("\n").filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const turns = [];
  for (const r of rows) {
    if (!(r.type === "user" || r.type === "assistant") || !r.message) continue;
    const c = r.message.content;
    let text = "";
    // SAFETY: this IS the transcript I/O boundary — the jsonl row was JSON.parse'd above and
    // Claude message content is documented as a string or an array of typed blocks; the two
    // branches decode exactly those shapes, anything else stays "".
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    if (typeof c === "string") text = c;
    else if (Array.isArray(c)) text = c.filter(b => b?.type === "text").map(b => b.text).join("\n");
    text = (text || "").trim();
    if (!text || text.startsWith("<task-notification") || text.startsWith("<command")) continue;
    turns.push(`### ${r.type.toUpperCase()}\n${text.slice(0, 2400)}`);
  }
  return turns;
}

// Build a digest that spans the WHOLE session: the opening turns (the task &
// goal framing), an even sample of the middle (the arc of the work), and a
// fuller recent tail (current state). The old hook kept only the last 16KB —
// on a multi-hour session that captured only the final moments.
function digest(turns, budget = 56_000) {
  const joined = turns.join("\n\n");
  if (joined.length <= budget) return joined;

  const headN = Math.min(6, turns.length);
  const tailN = Math.min(24, Math.max(0, turns.length - headN));
  const head = turns.slice(0, headN);
  const tail = turns.slice(turns.length - tailN);
  const midPool = turns.slice(headN, turns.length - tailN);

  // Evenly sample the middle so the summarizer sees the whole trajectory.
  const midKeep = 18;
  const mid = [];
  if (midPool.length > 0) {
    const step = Math.max(1, Math.floor(midPool.length / midKeep));
    for (let i = 0; i < midPool.length && mid.length < midKeep; i += step) mid.push(midPool[i]);
  }
  let out = [
    ...head,
    midPool.length ? "### … (mid-session, evenly sampled) …" : "",
    ...mid,
    tail.length ? "### … (recent) …" : "",
    ...tail,
  ].filter(Boolean).join("\n\n");
  if (out.length > budget) out = out.slice(out.length - budget); // never blow the budget
  return out;
}

// Where scrooge actually lives: it installs into ~/.local/bin, which is not on a hook's or launchd
// job's PATH, so `command -v` failed exactly on the automatic paths. Resolve an absolute path and exec THAT.
const SCROOGE_DIRS = [
  join(homedir(), ".local", "bin"),
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
];
function resolveScrooge() {
  if (process.env.TRANTOR_NO_SCROOGE === "1") return "";   // opt out (tests / no-LLM summary)
  if (process.env.TRANTOR_SCROOGE_BIN && existsSync(process.env.TRANTOR_SCROOGE_BIN)) return process.env.TRANTOR_SCROOGE_BIN;
  try {
    const p = execSync("command -v scrooge", { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (p && existsSync(p)) return p;
  } catch {}
  for (const d of SCROOGE_DIRS) { const p = join(d, "scrooge"); if (existsSync(p)) return p; }
  return "";
}

export function buildSummary(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return "*(no transcript available to summarize)*";
  let convo = "";
  try { convo = digest(collectTurns(transcriptPath)); } catch { convo = ""; }
  if (!convo) return "*(transcript unreadable)*";
  const sys = "You are writing a SESSION HANDOFF so a fresh Claude Code session can take over without losing context. The text spans an entire (possibly multi-hour) session: opening turns, an even sample of the middle, and the recent tail. Produce a concise but COMPLETE markdown handoff with these sections: TASK (what we're doing + the goal), STATE (done / in-progress), READ FIRST (the files a successor must open before acting — name the project's memory index, current-state file, and any files actively edited or needed for the current task by exact path; do not list generic project docs like PRD, TDD, or README unless the session actually worked on them), KEY DECISIONS, OPEN THREADS & NEXT STEPS (concrete actions), KEY FILES & locations (exact paths). Be specific. Cover the whole arc, not just the end. The finished handoff must fit ~3500 characters — anything longer is capped with an elision marker and the elided middle (usually STATE) is exactly what the successor needed (#6528), so compress the arc, never drop a section. Do not pad.";
  // Cut the raw tail on a TURN boundary: a blind slice opens mid-sentence, and a successor cannot
  // tell a truncated thought from a complete one.
  const tail = (n) => {
    // Only trim to a turn boundary when we ACTUALLY truncated. When the whole digest fits, trimming
    // would throw away the session's opening — which is the part a successor needs most, and which
    // test-handoff.mjs rightly insists on.
    if (convo.length <= n) return convo;
    const cut = convo.slice(-n);
    const b = cut.indexOf("\n\n");
    return b > 0 && b < 2000 ? cut.slice(b + 2) : cut;
  };
  // Say WHICH failure this was. One string for "not installed" and "the call died" meant nobody
  // could tell a missing tool from a broken one, and the reason only ever reached stderr.
  const degraded = (why) =>
    `*(⚠️ DEGRADED HANDOFF — this is a raw transcript tail, not a written summary.*\n`
    + `*Reason: ${why}. It may open mid-thought and it OMITS anything older than the tail;*\n`
    + `*treat the project's memory files as the reliable record and re-read them before acting.)*\n\n${tail(12000)}`;

  const bin = resolveScrooge();
  if (bin) {
    try {
      // 29s observed summarizing a 56KB digest, so 60s left almost no headroom on a slow provider.
      return execSync(`${JSON.stringify(bin)} -t summarize -d medium --system ${JSON.stringify(sys)}`, {
        input: convo, encoding: "utf8", timeout: 180_000, maxBuffer: 8 * 1024 * 1024,
      }).trim() || degraded("the summarizer returned nothing");
    } catch (e) {
      const why = `the summarizer failed: ${String(e?.message || e).slice(0, 200)}`;
      process.stderr.write(`[trantor] scrooge summarize failed: ${e?.message}\n`);
      return degraded(why);
    }
  }
  return degraded("no summarizer is installed (scrooge was not found on PATH or in the usual locations)");
}

// The exact recent exchange, VERBATIM (not summarized/sampled) — so a baton-pass handoff carries the
// precise in-flight state (e.g. the live cs_live_… URL, the exact decision point) even if the scrooge
// narrative times out on a huge transcript. This is what lets the fresh session truly continue, not guess.
export function verbatimRecentTail(transcript, chars = 7000) {
  try { return collectTurns(transcript).join("\n\n").slice(-chars); } catch { return ""; }
}

// ---- #5648: the inline summary is the RECAP, not the record; #8222: the ~4KB budget is an
// INJECTION budget — the record persists the text UNCAPPED, this cut runs only at render time
// (sessionstart.mjs). Section-aware: every handoff shares the five-section shape, so a head+tail
// cut elides the middle — TASK / STATE / OPEN THREADS survive in full, KEY DECISIONS / KEY FILES elide.
const IS_SECTION_HEADER = /^\s*#{1,6}\s+\S/;
const MUST_KEEP_SECTION = /^\s*#{1,6}\s*(task|state|open threads|next steps|read[\s-]?first)\b/i;

// `cap` bounds the ELIDABLE sections, not the return value: must-keeps are never cut (#8222).
export function capSummary(text, cap = 4096) {
  const s = String(text || "");
  if (s.length <= cap) return s;
  const elide = "\n\n[…]\n\n";
  // Split into blocks at markdown headers; text before the first header is the title block.
  const blocks = [];
  let cur = null;
  for (const line of s.split("\n")) {
    if (IS_SECTION_HEADER.test(line)) { cur = { title: line, lines: [] }; blocks.push(cur); }
    else { if (!cur) { cur = { title: "", lines: [] }; blocks.push(cur); } cur.lines.push(line); }
  }
  const render = (b) => ((b.title ? `${b.title}\n` : "") + b.lines.join("\n")).replace(/^\n+/, "").replace(/\n+$/, "");
  // Must-keeps claim the budget first and are never cut (the leading H1 title rides with them);
  // headerless text has no sections to protect, so it is one elidable block like any other.
  const kept = new Map();
  let budget = cap;
  blocks.forEach((b, i) => {
    if ((i === 0 && b.title) || MUST_KEEP_SECTION.test(b.title)) {
      const r = render(b);
      kept.set(i, r);
      budget -= r.length + 2;   // the "\n\n" join
    }
  });
  // Elidables (KEY DECISIONS, KEY FILES, anything unrecognized) fill what remains, in order; past
  // the first one that does not fit, the marker stands for the rest. Must-keeps after that point
  // still render — a work order is never dropped for sitting behind a KEY DECISIONS.
  const parts = [];
  let over = false;
  blocks.forEach((b, i) => {
    if (kept.has(i)) { parts.push(kept.get(i)); return; }
    if (over) return;
    const r = render(b);
    if (r.length + 2 <= budget) { parts.push(r); budget -= r.length + 2; return; }
    over = true;
    let acc = "";
    for (const p of r.split("\n\n")) {
      if (acc.length + p.length + 2 > budget - elide.length) break;
      acc = acc ? `${acc}\n\n${p}` : p;
    }
    // One unbreakable paragraph bigger than the whole budget (a pathological summary) still keeps
    // its opening — a hard slice beats injecting nothing but the marker.
    if (!acc) acc = r.slice(0, Math.max(0, budget - elide.length));
    if (acc) parts.push(acc);
  });
  return parts.join("\n\n") + (over ? elide : "");
}

// Trantor State — the structured field on the record (TDD §4.5). `summary` is written as before;
// `state` rides beside it, validated on write and NEVER capped, so capSummary cannot eat a member (#6528).

/** Dark by default. The prose path is untouched either way; this flag only decides whether the
 *  structured field is built and rendered (TDD §4.5, "Fallback"). The hooks never source
 *  ~/.agent-bus/.env, so the flag resolves like the runner's: process env first, that file second
 *  (#12069), and a TRANTOR_STATE=0 master switch turns it off (#12070). */
export function stateHandoffEnabled(env = process.env, file) {
  return stateFeatureOn("TRANTOR_STATE_HANDOFF", resolveStateFlags(env, file));
}

/** The bus id of the seat writing this handoff — matches mcp.mjs/sessionstart.mjs, ignoring a
 *  foreign project's RELAY_SESSION/RELAY_AGENT when writing for a different project (#15855). */
export function resolveSeat(projectName, env = process.env) {
  const explicit = String(env.RELAY_SESSION || "").trim();
  const colon = explicit.lastIndexOf(":");
  const explicitProject = colon >= 0 ? explicit.slice(colon + 1) : "";
  if (explicit && (!projectName || !explicitProject || explicitProject === projectName)) return explicit;
  const envProject = String(env.RELAY_PROJECT || "").trim();
  const foreign = !!projectName && ((!!explicitProject && explicitProject !== projectName) || (!!envProject && envProject !== projectName));
  const agent = foreign ? "" : String(env.RELAY_AGENT || env.RELAY_AGENT_FALLBACK || "").trim();
  return agent ? `${agent}:${projectName}` : `${hostId()}:${projectName}`;
}

// ── #7037: one SIGNED, synchronous hub call whose error cannot be mistaken for data. A 401 body is
// valid JSON, so an unsigned read once parsed a refusal as an empty list; this returns { ok, status,
// json, reason } and never a bare list. Synchronous because this whole path is; signedHeaders is sync.
function hubCallSync(path, { project, session, method = "GET", body, timeoutMs = 2500 } = {}) {
  const url = relayUrl(project) + path;
  let headers = {};
  try {
    headers = signedHeaders(loadIdentity(session || resolveSeat(project || "")), url, { method, body });
  } catch { /* unsigned is still worth attempting — the hub decides, not us */ }
  const args = Object.entries(headers).map(([k, v]) => `-H ${JSON.stringify(`${k}: ${v}`)}`);
  if (method !== "GET") args.push("-X", method);
  // #14823: single-quoted for the shell. Bare, `{"project":...}` was brace-expanded and dequoted, so
  // every POST /handoff reached the hub as garbage, got a 400, and the storm guard failed open.
  if (body !== undefined) args.push("-H 'content-type: application/json'", "-d", `'${JSON.stringify(body).replace(/'/g, "'\\''")}'`);
  try {
    // maxBuffer is NOT decoration: /tasks on this project is 1.6MB across 941 cards, and execSync's
    // 1MB default turns that into ENOBUFS — which the old catch would have swallowed straight back
    // into the same silent 0. A fix that only signed the request would still have failed here.
    const out = execSync(
      `curl -s --max-time ${Math.ceil(timeoutMs / 1000)} ${args.join(" ")} -w '\\n%{http_code}' ${JSON.stringify(url)}`,
      { encoding: "utf8", timeout: timeoutMs + 500, maxBuffer: 32 * 1024 * 1024 });
    const cut = out.lastIndexOf("\n");
    const status = Number(out.slice(cut + 1).trim()) || 0;
    const text = cut >= 0 ? out.slice(0, cut) : out;
    let json = null; try { json = text ? JSON.parse(text) : null; } catch {}
    if (status < 200 || status >= 300) {
      return { ok: false, status, json, reason: json?.error ? `HTTP ${status}: ${json.error}` : `HTTP ${status}` };
    }
    return { ok: true, status, json, reason: "" };
  } catch (e) {
    return { ok: false, status: 0, json: null, reason: e?.message || "unreachable" };
  }
}

// A refusal is worth exactly one line on stderr, and it must name the endpoint and the reason — the
// whole cost of this bug was that it made no sound at all. Never throws into the handoff path: a
// session losing its baton over a warning is a worse failure than the one being reported.
function warnHubRead(what, r) {
  try { process.stderr.write(`[trantor] handoff: ${what} unavailable — ${r.reason || "unknown"}; continuing without it\n`); } catch {}
}

/**
 * Which card this handoff belongs to: `TRANTOR_CARD` wins, else /catchup on a 2s budget (#7037: /tasks
 * blows it). A truncated bucket reports UNKNOWN, never 0; a down hub costs a card number, never the handoff.
 */
export function resolveHandoffCard({ projectName, seat, env = process.env } = {}) {
  const told = Number(env.TRANTOR_CARD);
  if (Number.isInteger(told) && told > 0) return told;
  const r = hubCallSync(`/catchup?project=${encodeURIComponent(projectName)}`, { project: projectName, session: seat });
  if (!r.ok) { warnHubRead(`card lookup for ${projectName}`, r); return 0; }
  const CAP = 8;                       // hub-side pick() limit; keep in step with /catchup
  for (const status of ["doing", "testing"]) {
    const bucket = Array.isArray(r.json?.[status]) ? r.json[status] : [];
    const mine = bucket
      .filter(t => t && Number.isInteger(t.id) && t.assignee === seat)
      .sort((a, b) => (b.updated || 0) - (a.updated || 0));
    if (mine.length) return mine[0].id;
    if (bucket.length >= CAP) {
      warnHubRead(`card lookup for ${projectName}`,
        { reason: `/catchup ${status} list truncated at ${CAP} — this seat's card may exist but was not returned` });
      return 0;
    }
  }
  return 0;
}

/**
 * Attach the structured working state: the sidecar when one exists, else derived from git + the STATE
 * block. Invalid state attaches `null` and logs, never blocking a handoff. @returns {object|null}
 */
export function attachState(rec, { project, seat, card, worktree, env = process.env } = {}) {
  if (!stateHandoffEnabled(env)) return null;
  try {
    const name = project || rec?.projectName || "";
    const who = seat || resolveSeat(name, env);
    const no = Number.isInteger(card) ? card : 0;
    const cwd = worktree || rec?.project || "";

    let state = null;
    const sidecar = statePath(who, no, name);
    if (sidecar && existsSync(sidecar)) {
      const r = readState(who, no, { project: name, cwd, recover: false });
      if (!r.ok) throw new Error(`sidecar rejected: ${r.code} at ${r.at} — ${r.message}`);
      state = r.state;
    } else {
      state = deriveState({ project: name, seat: who, card: no, worktree: cwd, handoffText: rec?.summary || "" });
    }

    const why = state ? stateError(state) : "no state could be derived";
    if (why) throw new Error(why);
    rec.state = state;
    return state;
  } catch (e) {
    process.stderr.write(`[trantor] handoff state skipped: ${e?.message || e}\n`);
    rec.state = null;
    return null;
  }
}

/** The state as the successor reads it: one compact block, bounded by the schema's own caps, with
 *  the absence of credit stated rather than implied. */
export function renderStateBlock(state) {
  const line = (items) => items.map(i => `${i.id} ${i.text}${i.paths?.length ? ` [${i.paths.join(", ")}]` : ""}`).join("; ");
  const rows = [];
  if (state?.task) rows.push(`task: ${state.task}`);
  for (const [list, label] of [["done", "done"], ["in_flight", "in flight"], ["next", "next"], ["blockers", "blockers"]]) {
    const items = state?.[list] || [];
    if (!items.length) continue;
    const more = list === "done" && state.done_count ? ` (+${state.done_count} compacted)` : "";
    rows.push(`${label} (${items.length}${more}): ${line(items)}`);
  }
  const files = state?.files || {};
  const paths = Object.keys(files);
  const verified = paths.filter(p => files[p].verified === true);
  if (paths.length) rows.push(`files: ${paths.length} touched, ${verified.length} verified${verified.length ? ` — ${verified.join(", ")}` : ""}`);
  const verify = Object.entries(state?.verify || {});
  if (verify.length) rows.push(`verify: ${verify.map(([k, v]) => `${k}=${v}`).join(" ")}`);
  if (!rows.length) return "";   // nothing to render is not a block with a warning in it
  if (!verified.length) {
    rows.push("NO PATH IS VERIFIED HERE — no gate ran at the handoff. Nothing in this block is evidence: re-earn it before you move anything to done.");
  }
  if (state.notes) rows.push(`notes: ${state.notes}`);
  return rows.join("\n");
}

// How fresh a model-authored handoff must be before an automatic digest DEFERS to it: 15 minutes.
// Older than that, the state it describes has likely moved on — compose fresh.
const FRESH_HANDOFF_SEC = 15 * 60;
const MANUAL_TRIGGERS = ["manual-skill", "manual-baton", "relay_handoff-tool"];

// The newest unconsumed MODEL-authored handoff for this project, if still fresh (#5648): the automatic
// digest is the fallback, never the replacement for the author's exact words.
export function freshAuthoredHandoff(projectName, nowS = nowSec() || Math.floor(Date.now() / 1000)) {
  try {
    if (!existsSync(HANDOFF_DIR)) return null;
    const re = new RegExp("^" + String(projectName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-(\\d+)\\.json$");
    const cands = readdirSync(HANDOFF_DIR)
      .map(f => { const m = re.exec(f); return m ? { f, stamp: Number(m[1]) } : null; })
      .filter(Boolean)
      .sort((a, b) => b.stamp - a.stamp)
      .map(x => join(HANDOFF_DIR, x.f));
    for (const p of cands) {
      try {
        const r = JSON.parse(readFileSync(p, "utf8"));
        if (r.consumed !== false) continue;
        if (!MANUAL_TRIGGERS.includes(r.trigger)) continue;
        if (nowS - (Number(r.stamp) || 0) > FRESH_HANDOFF_SEC) continue;
        return r;
      } catch {}
    }
  } catch {}
  return null;
}

// mode:"attended"|"unattended" on every handoff record (#5648) — WHO pulls the baton trigger.
// Read from the resolved autonomy dials (the same JSON `trantor autonomy json` prints):
// baton:"auto" means the arm-at-warn → fire-at-turn-boundary chain runs itself (unattended);
// the default "ask" keeps the operator in the loop (attended). Fail closed to "attended".
export function handoffMode(projectName) {
  try {
    const a = resolveAutonomy(projectName, loadAutonomy());
    return a.baton === "auto" ? "unattended" : "attended";
  } catch { return "attended"; }
}

// ---- write + announce + spawn ----------------------------------------------
/** Append one §5 state transition to a handoff's own file — the machine's ledger rides the
 *  record it describes (SYSTEM-CONTRACT §5): every owner of a transition already holds this
 *  file, it survives both sessions it connects, and no network is involved. Best-effort. */
export function appendHandoffState(id, state, by = "") {
  try {
    const p = join(HANDOFF_DIR, `${id}.json`);
    const rec = JSON.parse(readFileSync(p, "utf8"));
    if (!Array.isArray(rec.states)) rec.states = [];
    rec.states.push({ state, ts: nowSec() || Math.floor(Date.now() / 1000), by });
    writeFileSync(p, JSON.stringify(rec, null, 2));
    return true;
  } catch { return false; }
}

export function writeHandoff({ projectDir, sessionId, transcript, trigger, summary, force = false, projectName: projectNameArg, agent = "claude" }) {
  // #6074: the NAME may come from the session's registration (resolveHandoffSurface), not from
  // this directory's basename — a subfolder cwd must not rename the project on the record.
  const projectName = projectNameArg || basename(projectDir);
  // #15855: sign every hub call with the enrolled seat identity, never the harness session UUID.
  const seat = resolveSeat(projectName);
  // Server-side storm guard: a session on OLD hooks can re-fire context-warn handoffs every few minutes,
  // so ask the hub for clearance; manual and at-wall handoffs force through. Fail-OPEN when the hub is unreachable.
  if (!force) {
    // #7037: this is the costliest of the three unsigned reads. A 401 body parses, `r.allow` comes
    // back undefined, `undefined === false` is false — so the guard said "go" on every handoff and
    // the storm it exists to stop had nothing standing in its way. Signed now, and a REFUSAL is
    // distinguished from a DENIAL: only a hub that answered gets to allow or deny.
    const r = hubCallSync("/handoff", {
      project: projectName, session: seat, method: "POST",
      body: { project: projectName, session: sessionId || seat || "handoff", trigger: trigger || "auto" },
    });
    if (!r.ok) warnHubRead("storm guard", r);   // fail-OPEN, but never silently
    else if (r.json && r.json.allow === false) return { skipped: true, reason: r.json.reason || "storm-guard", sinceSec: r.json.sinceSec };
  }
  if (!existsSync(HANDOFF_DIR)) mkdirSync(HANDOFF_DIR, { recursive: true });
  // #5648: an automatic digest must never recompose+supersede a FRESH model-authored handoff —
  // if one exists (<15min, unconsumed), point the baton at THAT and write nothing, so the caller's
  // spawn path proceeds on the authored handoff exactly as if it had just written it. #8263: the
  // defer keys on the TRIGGER — manual-skill/manual-baton IS the model's newer words and must land.
  const fresh = freshAuthoredHandoff(projectName);
  if (fresh && !MANUAL_TRIGGERS.includes(trigger)) return { deferred: true, file: join(HANDOFF_DIR, `${fresh.id}.json`), record: fresh };
  const stamp = nowSec() || Date.now();
  let gitStatus = "";
  try { gitStatus = execSync("git -C " + JSON.stringify(projectDir) + " status --short 2>/dev/null | head -30", { encoding: "utf8" }).trim(); } catch {}
  // #8222: persist the narrative UNCAPPED — a record has no context budget, and cutting here
  // DESTROYS the work order rather than hiding it (trantor-1789869270 lost its numbered OPEN
  // THREADS this way). The ~4KB budget is enforced at injection (sessionstart.mjs); the verbatim
  // tail is not embedded — transcript_path points at the full exchange (#5648).
  let narrative = summary ?? buildSummary(transcript);
  // #8232 floor: readFirstPaths short-circuits on an empty list, so a summary naming no read-first
  // paths disarms the #8162 gate — every check downstream passes vacuously, and the summarizer
  // produced exactly that before #8232 asked it for the section. The memory index is knowable
  // without the model; PRD and TDD stay the summarizer's to find (only it knows they exist).
  if (!readFirstPaths(narrative, { projectDir }).length) {
    const mem = memoryIndexPath(projectDir);
    if (mem) narrative += `\n\n## READ FIRST\n${mem}`;
  }
  // Sub-agent manifest SNAPSHOT (fallback). The successor should re-derive it LIVE via
  // `trantor agents <sid>` (catches files an agent finished that were clobbered AFTER this
  // snapshot — the kill that motivated this corrupted a completed 30KB lib post-handoff). This
  // baked copy is just orientation if the live command isn't available. Best-effort; never throws.
  let subagents = null;
  try { subagents = deriveSubagentManifest(transcript, { projectRoot: projectDir }); } catch {}
  // Open verification gates MUST survive the handoff as structure, not prose. Signed (#7037): an
  // unreadable list is reported, because a record claiming zero gates is worse than one admitting it could not ask.
  let verifyGates = [];
  {
    const r = hubCallSync(`/verify-gates?project=${encodeURIComponent(projectName)}`, { project: projectName, session: seat });
    if (r.ok) verifyGates = Array.isArray(r.json?.gates) ? r.json.gates : [];
    else warnHubRead(`verify gates for ${projectName}`, r);
  }
  const record = {
    id: `${projectName}-${stamp}`,
    project: projectDir, projectName, machine: hostname(),
    session_id: sessionId || "", trigger: trigger || "auto",
    transcript_path: transcript || "", stamp: Number(stamp) || 0,
    // model-authored summary, persisted UNCAPPED (#8222) — the ~4KB cap lives at injection time;
    // the full story also lives at transcript_path
    summary: narrative, agent,
    // attended|unattended — who pulls the baton trigger (resolved autonomy `baton` dial)
    mode: handoffMode(projectName),
    gitStatus, subagents, verifyGates, consumed: false,
    // The §5 machine's ledger: every transition appends here via appendHandoffState.
    states: [{ state: "written", ts: Number(stamp) || 0, by: sessionId || "" }],
  };
  // The structured field (TDD §4.5), dark behind TRANTOR_STATE_HANDOFF. It is attached AFTER the
  // record is built because it reads `summary` — the model's own STATE block is one of its two
  // sources — and BEFORE the write, so the field lands in the same file the successor loads.
  attachState(record, { project: projectName, seat, card: resolveHandoffCard({ projectName, seat }), worktree: projectDir });
  // #13871: facts from git and the board (not the model), then the current-state memory file.
  record.facts = computeFacts({ projectDir, projectName, hubGet: (path) => hubCallSync(path, { project: projectName, session: seat }) });
  applyCurrentState({ record, projectDir, facts: record.facts });
  const file = join(HANDOFF_DIR, `${record.id}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2));
  supersedeOlderHandoffs(projectName, record.id);
  // #14823: the storm-guard POST above is the hub's only handoff log entry, and a forced handoff
  // (manual skill, baton, at-wall) skipped it, so the Dashboard said "No handoffs yet" right after
  // one. Log it now with force, which the hub records without the cooldown check.
  if (force) {
    const r = hubCallSync("/handoff", {
      project: projectName, session: seat, method: "POST",
      body: { project: projectName, session: sessionId || seat || "handoff", trigger: trigger || "auto", id: record.id, force: true },
    });
    if (!r.ok) warnHubRead("handoff log", r);
  }
  return { file, record };
}

// Retire any OTHER still-unconsumed handoff for the same project the moment a newer one lands. The
// fresh session loads the newest-unconsumed; leaving stale siblings around means a scrambled spawn
// (or a future session) could load an out-of-date snapshot. Marking them consumed:true + superseded
// keeps exactly one live handoff per project. Best-effort; never throws into the caller.
export function supersedeOlderHandoffs(projectName, keepId) {
  try {
    if (!existsSync(HANDOFF_DIR)) return;
    const re = new RegExp("^" + String(projectName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "-(\\d+)\\.json$");
    for (const f of readdirSync(HANDOFF_DIR)) {
      if (!re.test(f)) continue;
      const p = join(HANDOFF_DIR, f);
      try {
        const rec = JSON.parse(readFileSync(p, "utf8"));
        if (rec.id === keepId || rec.consumed) continue;
        rec.consumed = true; rec.superseded = true; rec.supersededBy = keepId;
        writeFileSync(p, JSON.stringify(rec, null, 2));
      } catch {}
    }
  } catch {}
}

// --- baton pass: the original session's Terminal window (macOS), so the fresh session can replace it ---
// Walk the process tree to the controlling tty (the hook itself may show "??" but its parent claude
// owns the Terminal's tty). Returns "/dev/ttysNNN" or "".
export function controllingTty() {
  for (const pid of [process.pid, process.ppid, getPpid(process.ppid)]) {
    if (!pid) continue;
    try { const t = execSync(`ps -o tty= -p ${pid}`, { encoding: "utf8" }).trim(); if (t && t !== "??" && t !== "?") return "/dev/" + t; } catch {}
  }
  return "";
}
function getPpid(pid) { if (!pid) return 0; try { return Number(execSync(`ps -o ppid= -p ${pid}`, { encoding: "utf8" }).trim()) || 0; } catch { return 0; } }

// Find the Terminal.app window id whose selected tab is on `tty` — the window to close on takeover.
export function terminalWindowForTty(tty) {
  if (process.platform !== "darwin" || !tty) return "";
  const osa = `tell application "Terminal"
    repeat with w in windows
      try
        if (tty of selected tab of w) is "${tty}" then return (id of w) as string
      end try
    end repeat
    return ""
  end tell`;
  // Pass the MULTI-LINE script via stdin, not `-e`: a single -e arg keeps the newlines as literal "\n"
  // and osascript dies on them, which silently returned "" and made callers grab the WRONG window.
  try { return execSync(`osascript`, { input: osa, encoding: "utf8", timeout: 3000 }).trim(); } catch { return ""; }
}

// Arm the baton-close watcher: a DETACHED process that waits until the fresh session consumes the
// handoff (consumed:true), then closes the original Terminal window. Never closes blind: aborts on
// timeout (fresh never showed) and re-validates the window's tty before closing.
export function armBatonClose(handoffFile, originalWindowId, originalTty, conf = readConfig(), { auto = false } = {}) {
  try {
    if (process.platform !== "darwin" || !originalWindowId) return false;
    if (process.env.TRANTOR_NO_BATON_CLOSE === "1" || conf.batonClose === false) return false;
    // SAFETY: an AUTOMATIC baton must NEVER close the original session; auto-close is strictly opt-in
    // (config.autoCloseOriginal:true). Manual /trantor:handoff closes, non-destructively.
    if (auto && conf.autoCloseOriginal !== true) return false;
    const closer = join(HERE, "..", "..", "bin", "baton-close.mjs");
    if (!existsSync(closer)) return false;
    const child = spawn(process.execPath, [closer, handoffFile, String(originalWindowId), originalTty || ""], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch { return false; }
}

export async function pingBus(projectName, id) {
  // The detached handoff worker announces on the bus. `from` is the enrolled seat identity so /send's
  // from==signer binding holds; signedPost is fail-open (a down hub never breaks the baton pass).
  const from = resolveSeat(projectName);
  await signedPost("/send", { from, to: "all",
    text: `📋 Handoff ready for ${projectName} — open a fresh session here to take over (id ${id}).` },
    { session: from, project: projectName, timeoutMs: 2000 });
}

// Spawn a fresh same-agent session (macOS) that takes over via the handoff.
// OPT-IN (#14322): only when ~/.agent-bus/config.json has "autoHandoffPrompt": true (a Terminal prompt
// with a timeout, default button "Open fresh session"). env TRANTOR_NO_HANDOFF_SPAWN=1 is a hard off.
export function autoHandoffEnabled(conf = readConfig(), env = process.env) {
  return conf?.autoHandoffPrompt === true && env.TRANTOR_NO_HANDOFF_SPAWN !== "1";
}
// What the hook says instead of spawning: the handoff is on disk, here is how to continue.
export function manualContinueLine(file = "") {
  return `Auto handoff is off, so no new window was opened${file ? ` (handoff saved: ${file})` : ""}. To continue in a fresh session, run \`trantor handoff\` here, or start a new session in this project: it picks the handoff up and recaps it before you say anything. Turn on the auto prompt with "autoHandoffPrompt": true in ~/.agent-bus/config.json.`;
}
export function maybeSpawn(projectDir, conf = readConfig(), handoffFile = "", deps = {}) {
  // Injection points, for the same reason spawnBaton has them: "A DRILL MUST BE ABLE TO SAY NO —
  // a path that spawns windows needs an off switch or it cannot be tested honestly." maybeSpawn had
  // none, so its pane branch was never drilled, and that is exactly where #8089 lived for weeks.
  const _pane = deps.paneSurfaceEnv || paneSurfaceEnv;
  const _spawnPane = deps.spawnPaneBaton || spawnPaneBaton;
  const _hasPane = deps.hasOrchPane || hasOrchPane;
  const _platform = deps.platform || process.platform;
  const _env = deps.env || process.env;
  const _log = deps.log || ((s) => process.stderr.write(s));
  try {
    if (_platform !== "darwin") return false;
    if (_env.TRANTOR_NO_HANDOFF_SPAWN === "1") return false;
    // #8089 REVERTED — the APP owns pane replacement: handoff_now runs `trantor handoff --write-only`
    // then its OWN idle gate/kill/reopen (#6081, #5509). A pane gets no Terminal window and no baton
    // driver from here; spawning one put a SECOND driver on the pane, racing the app's and breaking
    // the chat button + skill. #8089's stranding lives in the SKILL path — fix it there or not at all.
    if (_pane(_env)) {
      _log(`[trantor] session lives in herdr pane ${_pane(_env)} — no Terminal window and no baton driver from here; the app (or the skill path) owns the replacement\n`);
      return false;
    }
    if (!autoHandoffEnabled(conf, _env)) return false;
    if (_hasPane(basename(projectDir))) {
      _log(`[trantor] orch pane hosts ${basename(projectDir)} — no Terminal window; the app or the skill path claims the handoff
`);
      return false;
    }
    const script = join(HERE, "..", "..", "bin", "handoff-prompt.sh");
    if (!existsSync(script)) { _log(`[trantor] handoff-prompt.sh missing\n`); return false; }
    const timeout = String(conf.handoffPromptTimeout || 25);
    // Injectable (deps.spawnPrompt): this line opens a REAL Terminal window, and a drill reaching it
    // opens one per run — test-pane-baton-spawn's "no pane" case fell through here on every npm test
    // and four windows landed on the operator's desktop before anyone noticed; only a non-existent
    // fixture path stopped each from starting a live billable session.
    const child = (deps.spawnPrompt || spawn)("/bin/bash", [script, projectDir, timeout], { detached: true, stdio: "ignore" });
    if (child?.unref) child.unref();
    return true;
  } catch (e) { process.stderr.write(`[trantor] maybeSpawn error: ${e?.message}\n`); return false; }
}

/** #8232: the one read-first path knowable WITHOUT the model — the project's own memory index.
 *  #13875: resolved via memoryDirectory's shared slug — every non-alphanumeric becomes "-", so a
 *  DOTTED path lands in the folder Claude Code loads; the old slash-only rule found no index
 *  there and quietly disarmed the gate. "" when the project has none. */
export function memoryIndexPath(projectDir) {
  try {
    const p = join(memoryDirectory(projectDir || ""), "MEMORY.md");
    return existsSync(p) ? p : "";
  } catch { return ""; }
}

/** The files a handoff tells its successor to READ FIRST (#8162) as DATA, so something downstream
 *  can check it. Recognised: a `READ FIRST`/`READ-FIRST`/`Read first:` heading or line, and every
 *  path-looking token until the next blank line or heading — narrow on purpose: a path in passing
 *  is not a reading order. @returns {string[]} paths, deduped, capped */
export function readFirstPaths(summary, { max = 6, projectDir = process.cwd() } = {}) {
  const text = String(summary || "");
  const out = [];
  const lines = text.split(/\r?\n/);
  let collecting = false;
  for (const raw of lines) {
    const line = raw.trim();
    const opens = /read[\s-]?first/i.test(line);
    if (!collecting && !opens) continue;
    if (collecting && (line === "" || /^#{1,6}\s/.test(line))) break;
    collecting = true;
    // Preserve bracketed routes and globs as whole tokens; never turn a suffix into a path.
    for (const m of line.matchAll(/`([^`]+)`|"([^"]+)"|'([^']+)'|[^\s`"'<>]+/g)) {
      const p = (m[1] || m[2] || m[3] || m[0]).replace(/^\(|[),;:]$/g, "");
      if (!/\.(?:md|mjs|js|ts|tsx|json|sql|rs|py|sh|txt)$/.test(p) || /[*?]/.test(p)) continue;
      const full = p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(projectDir, p);
      try { if (!statSync(full).isFile()) continue; } catch { continue; }
      if (!out.includes(p)) out.push(p);
      if (out.length >= max) return out;
    }
  }
  return out;
}

/** Which of `paths` this session actually OPENED, read off its own transcript (#8162) — ground
 *  truth, not testimony: a Read/Grep/Glob tool call naming the path is evidence, "I have read the
 *  handoff" is not. Matches basename as well as full path. @returns {{read: string[], missed: string[]}} */
export function pathsReadIn(transcriptPath, paths, { projectDir = process.cwd() } = {}) {
  const want = (paths || []).filter(Boolean);
  if (!want.length) return { read: [], missed: [] };
  let body = "";
  try { body = readFileSync(transcriptPath, "utf8"); } catch { return { read: [], missed: want }; }
  // Only the tool CALLS count. A path quoted in the injected handoff summary, or in the model's own
  // prose, must never read as "opened" — that is precisely the proxy this card exists to kill.
  const opened = new Set();
  for (const line of body.split("\n")) {
    let row;
    try { row = asRecord(JSON.parse(line)); } catch { continue; }
    if (row?.type !== "assistant" || row.isSidechain) continue;
    for (const call of Array.isArray(row.message?.content) ? row.message.content : []) {
      if (call.type !== "tool_use") continue;
      if (["Read", "Grep", "Glob", "NotebookRead"].includes(call.name)) {
        for (const key of ["file_path", "path", "pattern"]) {
          const path = asString(asRecord(call.input)?.[key]);
          if (path !== null) opened.add(path);
        }
      }
      const command = asString(asRecord(call.input)?.command);
      if (call.name !== "Bash" || command === null) continue;
      const tokens = command.match(/"[^"]*"|'[^']*'|[^\s;&|]+|[;\n&|]+/g) || [];
      let reader = false, commandStart = true;
      for (const token of tokens) {
        if (/^[;\n&|]+$/.test(token)) { reader = false; commandStart = true; continue; }
        const word = token.replace(/^["']|["']$/g, "");
        if (commandStart) { commandStart = false; reader = /^(?:\/[^ ]*\/)?(?:cat|sed|head)$/.test(word); continue; }
        if (reader && !word.startsWith("-")) opened.add(word);
      }
    }
  }
  // Claude Code loads the project's memory index into the successor's context at startup.
  // Only that exact index is implicit; similarly named files still require a tool read.
  const index = memoryIndexPath(projectDir);
  const hit = (p) => {
    const full = p.startsWith("~/") ? join(homedir(), p.slice(2)) : resolve(projectDir, p);
    if (index && full === index) return true;
    const base = p.split("/").pop();
    for (const o of opened) if (o === p || o.endsWith("/" + p) || (base && o.endsWith("/" + base)) || o === base) return true;
    return false;
  };
  const read = want.filter(hit);
  return { read, missed: want.filter(p => !read.includes(p)) };
}

/** Markdown on stdin, or a bare `trantor handoff`? A heredoc is a TEMP FILE, not a FIFO, and an
 *  isFIFO()-only check discarded the model's handoff while printing "handoff armed" (#8459).
 *  Character devices stay out: that is the TTY and the /dev/null a hook runs with.
 */
export function stdinCarriesMarkdown(fd = 0) {
  try { const st = fstatSync(fd); return st.isFIFO() || st.isFile(); } catch { return false; }
}

// The self-announcing fresh session command (single-quoted so it survives osascript→shell un-escaped).
// Brevity is the point, but #8162 found it had become permission not to READ: the summary is injected
// at SessionStart, so a 3-sentence recap is producible without opening a file. The order is now
// read-then-recap, and the recap stays short.
export const RECAP_CMD = "claude 'You have just taken over via handoff. FIRST open every file the handoff names as read-first — its memory notes, current-state file, and any files the handoff names — and do not answer until you have. They are the context the handoff exists to carry, and the summary is a pointer to them, not a substitute. THEN recap in at most 3 sentences: task, state, next step. Then wait for me. Keep all replies short by default: no status tables, no headers, no walls of text unless I explicitly ask for detail.'";

// ONE suppression check for every path that can open a terminal window: two names for it once let a
// drill set the wrong one and open eight live sessions in deleted temp directories, so both are honoured.
export function spawnSuppressed() {
  return process.env.TRANTOR_NO_HANDOFF_SPAWN === "1" || process.env.TRANTOR_NO_BATON_SPAWN === "1";
}

// Does this project have a hosted orchestrator pane? Then the PANE is the successor surface (#5509 W1):
// a stale tracked row costs only a skipped window, never a lost handoff (the handoff waits for the pane).
export function hasOrchPane(projectName) {
  try {
    const state = join(process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus"), "crew-windows.txt");
    if (!existsSync(state)) return false;
    return readFileSync(state, "utf8").split("\n").some(l => {
      const f = l.split("\t");
      return f[0] === projectName && f[1] === "orch";
    });
  } catch { return false; }
}

// ---- #6074: WHERE the session lives, and WHICH project it is. A session's OWN env knows its pane
// (HERDR_PANE_ID) and the registration knows the project name long before cwd is worth consulting.
// One resolver shared by write-handoff.mjs --baton and bin/baton.mjs, so the two paths cannot diverge.
export function paneSurfaceEnv(env = process.env) {
  return String(env.HERDR_PANE_ID || "").trim();
}

// Reverse orch-sessions.txt lookup: which project recorded THIS session id as its orchestrator
// thread. One row per project, "<project>\t<sid>" — written by `trantor open` / adopt / claim.
export function orchProjectForSession(sid) {
  try {
    if (!sid) return "";
    for (const line of readFileSync(orchSessionsPath(), "utf8").split("\n")) {
      const [p, s] = line.split("\t");
      if (p && s && s.trim() === String(sid).trim()) return p.trim();
    }
  } catch {}
  return "";
}

// Does the cwd actually lie inside THIS project's ground (#6218)? Two true homes: a directory
// named for the project (the project root or anything below it — the #6074 subfolder case), and
// the project's agent-bus worktrees (<bus>/worktrees/<project>/<seat>). Pure + exported so the
// drill can pin both without touching the operator's disk layout.
export function cwdInsideProject(projectName, dir, bus = process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus")) {
  if (!projectName || !dir) return false;
  const wt = join(bus, "worktrees", projectName);
  if (dir === wt || dir.startsWith(wt + sep)) return true;
  let cur = dir;
  for (;;) {
    if (basename(cur) === projectName) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

// The one resolver. Returns { project, projectDir, pane, surface }: pane = own pane id ("" if not hosted),
// surface = "pane" or "window", project = the REGISTERED name (a subfolder cwd never renames it).
// #6218: the badge wins only where it is TRUE, i.e. the cwd lies inside the named project or one of its
// worktrees; elsewhere the cwd resolves the project and ONE warning line names both.
export function resolveHandoffSurface({ projectDir, sessionId, env = process.env } = {}) {
  const dir = projectDir || env.CLAUDE_PROJECT_DIR || process.cwd();
  const badge = String(env.TRANTOR_ORCH || "").trim();
  let project = "";
  let foreignBadge = "";
  if (badge && badge !== "1") {                                      // `trantor open` badge carries the name
    if (cwdInsideProject(badge, dir)) project = badge;
    else foreignBadge = badge;                                       // the badge lies about this cwd
  }
  if (!project && !foreignBadge && env.RELAY_PROJECT) project = String(env.RELAY_PROJECT).trim();
  if (!project && !foreignBadge) project = orchProjectForSession(sessionId);
  // Last resort: the cwd (git-root aware). With a foreign badge, the shell's own RELAY_PROJECT
  // is scrubbed from the fallback's env — it is the same registration that just lied (#6218).
  if (!project) project = resolveProject(dir, foreignBadge ? { ...env, RELAY_PROJECT: "" } : env);
  if (foreignBadge) {
    console.error(`trantor handoff: TRANTOR_ORCH=${foreignBadge} but the working directory (${dir}) is not inside ${foreignBadge}'s project or its worktrees — saving the handoff for ${project} (resolved from the cwd)`);
  }
  return { project, projectDir: dir, pane: paneSurfaceEnv(env), surface: paneSurfaceEnv(env) ? "pane" : "window" };
}

export function spawnFresh(projectDir) {
  try {
    if (process.platform !== "darwin" || spawnSuppressed()) return false;
    if (paneSurfaceEnv()) return false;                    // #6074: pane sessions never open windows
    if (hasOrchPane(basename(projectDir))) return false;   // the pane is the successor surface (#5509)
    const script = join(HERE, "..", "..", "bin", "open-session.sh");
    if (!existsSync(script)) return false;
    const child = spawn("/bin/bash", [script, projectDir, RECAP_CMD], { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch { return false; }
}

// Terminal.app's front window (id + tty) — the fallback when there's no controlling tty (a manual
// handoff runs through the headless Bash tool). The session you're looking at when you invoke it.
export function frontTerminalWindow() {
  if (process.platform !== "darwin") return { id: "", tty: "" };
  try {
    const out = execSync(`osascript -e ${JSON.stringify(`tell application "Terminal" to return (id of front window as string) & "|" & (tty of selected tab of front window)`)}`,
      { encoding: "utf8", timeout: 3000 }).trim();
    const [id, tty] = out.split("|"); return { id: id || "", tty: tty || "" };
  } catch { return { id: "", tty: "" }; }
}

// Resolve the ORIGINAL window (id + tty) to close on takeover: controlling tty first, else the front
// window. MUST run BEFORE spawning the fresh session, which would otherwise be captured as frontmost.
export function resolveOriginalWindow() {
  let tty = controllingTty(), windowId = tty ? terminalWindowForTty(tty) : "";
  if (!windowId) { const f = frontTerminalWindow(); windowId = f.id; tty = f.tty; }
  return { windowId, tty };
}

// The pane leg of the baton (#5643): a DETACHED driver (bin/baton-pane.mjs) that survives this session's
// death runs idle-gate → graceful end → trantor open → kickoff. No window machinery: there is no window.
export function spawnPaneBaton(projectDir, handoffFile, paneId = "") {
  try {
    const script = join(HERE, "..", "..", "bin", "baton-pane.mjs");
    if (!existsSync(script)) return false;
    // #6074: when the dying session KNOWS its pane (HERDR_PANE_ID), pass it — the driver must
    // replace THAT pane, not guess one from a crew-windows row keyed by a cwd-derived name.
    const args = [script, "--project", projectDir, "--handoff", handoffFile];
    if (paneId) args.push("--pane", paneId);
    const child = spawn(process.execPath, args, { detached: true, stdio: "ignore" });
    child.unref();
    return true;
  } catch { return false; }
}

// MANUAL one-command baton: spawn the fresh session + arm the close of THIS window. Returns { spawned, armed, windowId }.
// ORDER IS LOAD-BEARING: resolve the original window BEFORE spawning, or the successor closes ITSELF.
// The seams (_resolveWindow/_spawnFresh/_armClose/_hasPane/_spawnPane) let that ordering be tested headlessly.
export function spawnBaton({ projectDir, handoffFile, conf = readConfig(),
  _resolveWindow = resolveOriginalWindow, _spawnFresh = spawnFresh, _armClose = armBatonClose,
  _hasPane = hasOrchPane, _spawnPane = spawnPaneBaton, _env = process.env }) {
  // A DRILL MUST BE ABLE TO SAY NO: a path that spawns windows needs an off switch or it cannot be tested
  // honestly. Reads the REAL env (spawnSuppressed) AND the injected _env, so a drill under a runner can exercise each branch.
  const suppressed = spawnSuppressed()
    || String(_env.TRANTOR_NO_HANDOFF_SPAWN || "") === "1" || String(_env.TRANTOR_NO_BATON_SPAWN || "") === "1";
  if (suppressed || conf.batonSpawn === false) {
    return { spawned: false, armed: false, windowId: "", suppressed: true };
  }
  // #6074, checked FIRST: HERDR_PANE_ID means the pane leg keyed by THAT pane id, regardless of cwd;
  // a pane session has no Terminal window, so the front-window fallback could only pick a stranger's.
  const paneId = paneSurfaceEnv(_env);
  if (paneId) {
    const spawned = _spawnPane(projectDir, handoffFile, paneId);
    return { spawned, armed: false, windowId: "", pane: true, paneId };
  }
  // Hosted pane (#5643): the pane IS the successor surface — no window is resolved, spawned, or
  // armed for closing. The detached driver replaces the session at the turn boundary.
  if (_hasPane(basename(projectDir))) {
    const spawned = _spawnPane(projectDir, handoffFile);
    return { spawned, armed: false, windowId: "", pane: true };
  }
  const { windowId, tty } = _resolveWindow();   // original window FIRST, while it's still frontmost
  const spawned = _spawnFresh(projectDir);
  if (!spawned) return { spawned: false, armed: false, windowId: "" };
  const armed = windowId ? _armClose(handoffFile, windowId, tty, conf) : false;
  return { spawned, armed, windowId };
}
