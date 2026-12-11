// The project's current-state memory file (#13871): handoffs wrote no memory, so every successor
// read a model summary written at a full context plus whatever dated note the index still named.
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";
import { memoryDirectory } from "../../lib/memory-pins.mjs";
import { handoffDir, readConfig } from "../../lib/project.mjs";
import { asString } from "../../lib/decode.mjs";
import { CAPS } from "../../lib/state/schema.mjs";
import { renderFacts } from "./handoff-facts.mjs";

export const STATE_FILE = "project_current_state.md";
export const STANDING_KEEP = 25;
const INDEX_LINE_RE = /\(project_current_state\.md\)/;
const DATED_RE = /^project_session_handoff_.*\.md$/;
const STANDING_HEAD = "## Standing facts and operator actions";
const PROGRESS_HEAD = "## Progress";
const PROGRESS_KEEP = 40;
const DONE_COMMITS_CAP = Math.min(30, CAPS.LIST);
const CAP_WARN_BYTES = 7500;
const NONE_LINE = "- none recorded";
const OPERATOR_ACTION_RE = /\b(?:operator|signed[\s-]in|sign-in|imported|approved)\b/i;
const COMMIT_PROGRESS_RE = /^-\s+(?:\d{4}-\d\d-\d\d\s+\d\d:\d\d\s+)?commit\s+[0-9a-f]{4,}\b/i;
const CARD_MOVE_RE = /(?:^|\s)(?:moved\s+)?(?:card\s+)?#(\d+)\s*(?:->|→|(?:moved\s+)?to)\s*(todo|doing|testing|done|failed|blocked)\b/i;
const CARD_NUM_RE = /(?:^|[^0-9A-Za-z_])#(\d+)\b/g;

export const currentStatePath = (projectDir) => join(memoryDirectory(projectDir), STATE_FILE);

const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

function git(dir, args) {
  if (!dir) return "";
  try {
    return execFileSync("git", ["-C", dir, ...args], {
      encoding: "utf8",
      timeout: 3000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch { return ""; }
}

function sectionLines(text, heading) {
  const lines = String(text || "").split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === heading);
  if (start < 0) return [];
  const out = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break;
    if (lines[i].startsWith("- ")) out.push(lines[i]);
  }
  return out;
}

/** The progress lines already in a state file, oldest first, so a rewrite keeps them. */
export function progressLines(text) {
  return sectionLines(text, PROGRESS_HEAD);
}

/** Standing facts and operator actions already recorded in a state file. */
export function standingFactLines(text) {
  return sectionLines(text, STANDING_HEAD).filter(l => l.trim() !== NONE_LINE);
}

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Optional operator names from config.json ("operatorNames": string[]). */
export function operatorNames(env = process.env) {
  const raw = readConfig(env)?.operatorNames;
  if (!Array.isArray(raw)) return [];
  return raw.map(v => (asString(v) || "").trim()).filter(Boolean);
}

function operatorNamesRegex(names) {
  const clean = (names || []).map(v => (asString(v) || "").trim()).filter(Boolean);
  if (!clean.length) return null;
  return new RegExp(`(?<![0-9A-Za-z_])(?:${clean.map(escapeRe).join("|")})(?![0-9A-Za-z_])`, "i");
}

export function isOperatorAction(line, names = operatorNames()) {
  const text = String(line || "");
  if (OPERATOR_ACTION_RE.test(text)) return true;
  const re = operatorNamesRegex(names);
  return re ? re.test(text) : false;
}

/** Carry standing facts forward and copy operator-action Progress lines, capped to newest 25. */
export function mergeStandingFacts(existing, progress, names = operatorNames()) {
  const out = [];
  const seen = new Set();
  const nameRe = operatorNamesRegex(names);
  const matches = (text) => OPERATOR_ACTION_RE.test(text) || (nameRe ? nameRe.test(text) : false);
  const add = (line) => {
    const trimmed = String(line || "").trim();
    if (!trimmed || trimmed === NONE_LINE || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  for (const l of existing || []) add(l);
  for (const l of progress || []) {
    if (matches(String(l || ""))) add(l);
  }
  return out.slice(-STANDING_KEEP);
}

function previousStateAnchor(prevText) {
  const s = String(prevText || "");
  const head = (/\(HEAD ([0-9a-f]{7,40})\)/i.exec(s) || [])[1] || "";
  const iso = (/Written by handoff \S+ at (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?)/.exec(s) || [])[1] || "";
  const ms = iso ? Date.parse(iso) : NaN;
  return { head, stamp: Number.isFinite(ms) ? Math.floor(ms / 1000) : 0 };
}

function previousHandoffRecord(projectName, currentId, currentStamp) {
  if (!projectName) return null;
  try {
    const dir = handoffDir();
    if (!existsSync(dir)) return null;
    const re = new RegExp(`^${String(projectName).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-(\\d+)\\.json$`);
    const files = readdirSync(dir)
      .map(f => { const m = re.exec(f); return m ? { f, stamp: Number(m[1]) } : null; })
      .filter(Boolean)
      .sort((a, b) => b.stamp - a.stamp);
    for (const { f, stamp } of files) {
      if (currentStamp > 0 && stamp > currentStamp) continue;
      try {
        const rec = JSON.parse(readFileSync(join(dir, f), "utf8"));
        if (currentId && rec?.id === currentId) continue;
        return { head: String(rec?.currentHead || rec?.facts?.head || ""), stamp: Number(rec?.stamp) || stamp };
      } catch {}
    }
  } catch {}
  return null;
}

function commitsInRange(projectDir, range) {
  const out = git(projectDir, ["log", range, "-n", String(DONE_COMMITS_CAP), "--format=%h%x09%s"]);
  if (!out) return [];
  return out.split("\n").filter(Boolean).map(line => {
    const tab = line.indexOf("\t");
    return tab >= 0
      ? { sha: line.slice(0, tab).trim(), subject: line.slice(tab + 1).replace(/\s+/g, " ").trim() }
      : { sha: "", subject: line.replace(/\s+/g, " ").trim() };
  }).filter(c => c.subject);
}

function commitsAfterStamp(projectDir, prevStamp) {
  const out = git(projectDir, ["log", "-n", String(DONE_COMMITS_CAP), "--format=%h%x09%ct%x09%s"]);
  if (!out) return [];
  const res = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [sha, ct, ...rest] = line.split("\t");
    const subject = rest.join("\t").replace(/\s+/g, " ").trim();
    if (subject && Number(ct) > prevStamp) res.push({ sha: sha.trim(), subject });
  }
  return res;
}

/** Git commits landed since the previous handoff, used to fill an empty Done list (#15854). */
export function commitsSincePreviousHandoff(projectDir, prevText = "", record = {}) {
  if (!projectDir || !git(projectDir, ["rev-parse", "--verify", "HEAD"])) return [];
  const fromState = previousStateAnchor(prevText);
  const anchor = (fromState.head || fromState.stamp)
    ? fromState
    : previousHandoffRecord(record?.projectName, record?.id, Number(record?.stamp) || 0);
  if (anchor?.head && git(projectDir, ["rev-parse", "--verify", `${anchor.head}^{commit}`])) {
    return commitsInRange(projectDir, `${anchor.head}..HEAD`);
  }
  if (anchor?.stamp > 0) return commitsAfterStamp(projectDir, anchor.stamp);
  if (git(projectDir, ["rev-parse", "--abbrev-ref", "@{u}"])) return commitsInRange(projectDir, "@{u}..HEAD");
  return [];
}

/** Card numbers whose latest Progress transition moved them to testing or done. */
export function finishedCardNumbers(progress) {
  const latest = new Map();
  for (const line of progress || []) {
    if (COMMIT_PROGRESS_RE.test(line)) continue;
    const m = CARD_MOVE_RE.exec(line);
    if (m) latest.set(m[1], m[2].toLowerCase());
  }
  const finished = new Set();
  for (const [id, status] of latest) {
    if (status === "testing" || status === "done") finished.add(id);
  }
  return finished;
}

function cardNumbersIn(text) {
  const nums = [];
  for (const m of String(text || "").matchAll(CARD_NUM_RE)) nums.push(m[1]);
  return nums;
}

/** Drop Next items whose card number(s) moved to testing or done in Progress (#15854). */
export function pruneFinishedNext(nextItems, progress) {
  const finished = finishedCardNumbers(progress);
  if (!finished.size) return [...(nextItems || [])];
  return (nextItems || []).filter(item => {
    const cards = cardNumbersIn(`${item?.id || ""} ${item?.text || ""}`);
    return !cards.length || !cards.every(c => finished.has(c));
  });
}

const section = (title, list) => `## ${title}\n${list.length ? list.join("\n") : NONE_LINE}\n`;
const items = (list) => (list || []).map(i => `- ${i.id} ${i.text}`);

function replaceStandingSection(text, list) {
  const block = section("Standing facts and operator actions", list).trimEnd();
  const lines = String(text || "").split(/\r?\n/);
  const start = lines.findIndex(l => l.trim() === STANDING_HEAD);
  if (start >= 0) {
    let end = start + 1;
    while (end < lines.length && !/^##\s+/.test(lines[end])) end++;
    return [...lines.slice(0, start), block, "", ...lines.slice(end)].join("\n");
  }
  const prog = lines.findIndex(l => l.trim() === PROGRESS_HEAD);
  if (prog >= 0) return [...lines.slice(0, prog), block, "", ...lines.slice(prog)].join("\n");
  return `${String(text || "").trimEnd()}\n\n${block}\n`;
}

function body({ record, facts, standing = [], done = [], inFlight = [], next = [], progress = [], head = "" }) {
  const st = record.state || null;
  const task = st?.task || (/## TASK\s*\n+([^\n]+)/i.exec(record.summary || "") || [])[1] || "not recorded";
  const when = new Date((record.stamp || 0) * 1000 || Date.now()).toISOString();
  const headTag = head ? ` (HEAD ${head})` : "";
  return [
    "---", "name: project_current_state",
    `description: Current task, git and board facts, standing facts, done, in flight and next for ${record.projectName}, rewritten at every handoff`,
    "metadata:", "  node_type: memory", "  type: project", "---",
    `# Current state of ${record.projectName}`,
    `Written by handoff ${record.id} at ${when}${headTag}. Rewritten at every handoff; the Progress list below is appended as the session works.`, "",
    `## Task\n${task}\n`, `## Facts\n${renderFacts(facts)}\n`,
    section("Standing facts and operator actions", standing),
    section("Done", items(done)), section("In flight", items(inFlight)), section("Next", items(next)),
    `${PROGRESS_HEAD}\n${progress.slice(-PROGRESS_KEEP).join("\n")}`.trimEnd(), "",
  ].join("\n");
}

/** One index line, added if absent, replaced in place if present, extras dropped. */
export function ensureIndexLine(memDir, id) {
  const p = join(memDir, "MEMORY.md");
  const line = `- [Current state](${STATE_FILE}) — task, git and board facts, progress; rewritten at each handoff (${id || "live"})`;
  const lines = read(p).split("\n");
  const first = lines.findIndex(l => INDEX_LINE_RE.test(l));
  const kept = lines.filter((l, i) => i === first || !INDEX_LINE_RE.test(l));
  if (first < 0) { while (kept.length && kept[kept.length - 1] === "") kept.pop(); kept.push(line); }
  else kept[kept.indexOf(lines[first])] = line;
  writeFileSync(p, kept.join("\n").replace(/\n*$/, "\n"));
  return p;
}

/** Dated handoff notes get a superseded line after their frontmatter; never deleted. */
export function supersedeDatedNotes(memDir) {
  const marked = [];
  const note = `> superseded by ${STATE_FILE}`;
  for (const f of existsSync(memDir) ? readdirSync(memDir) : []) {
    if (!DATED_RE.test(f)) continue;
    const p = join(memDir, f), text = read(p);
    if (text.includes(note)) continue;
    const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text);
    const at = fm ? fm[0].length : 0;
    writeFileSync(p, `${text.slice(0, at)}${note}\n${text.slice(at)}`);
    marked.push(f);
  }
  return marked;
}

/** READ FIRST: always names the current-state file first, never a dated handoff note. */
export function readFirstWith(summary, statePath) {
  const out = [];
  let inSec = false, named = false;
  for (const raw of String(summary || "").split(/\r?\n/)) {
    if (!inSec && /^\s*(?:#{1,6}\s*)?[*_]*read[\s-]?first\b/i.test(raw)) {
      inSec = true; named = true;
      out.push(raw, statePath);
      continue;
    }
    if (inSec && (raw.trim() === "" || /^#{1,6}\s/.test(raw))) inSec = false;
    if (!inSec) { out.push(raw); continue; }
    const cleaned = raw.replace(/\S*project_session_handoff_\S*/g, "");
    const bare = cleaned.replace(/^\s*(?:[-*]|\d+\.)\s*/, "");
    if (cleaned !== raw && !/[\w~/]/.test(bare)) continue;
    out.push(cleaned);
  }
  return named ? out.join("\n") : `${out.join("\n")}\n\n## READ FIRST\n${statePath}`;
}

/** One plain line when the index is near its 8 KB cap, "" otherwise. */
export function memoryCapWarning(memDir) {
  try {
    const size = statSync(join(memDir, "MEMORY.md")).size;
    return size > CAP_WARN_BYTES
      ? `MEMORY.md is ${size} bytes of its 8192 byte cap: the index is near its cap and needs pruning.` : "";
  } catch { return ""; }
}

/** Handoff-time write: file, index line, superseded notes. Mutates `record`; best-effort. */
export function applyCurrentState({ record, projectDir, facts }) {
  try {
    const memDir = memoryDirectory(projectDir), p = join(memDir, STATE_FILE);
    mkdirSync(memDir, { recursive: true });
    const prev = read(p);
    const progress = progressLines(prev);
    const standing = mergeStandingFacts(standingFactLines(prev), progress);
    const st = record.state || null;
    let done = Array.isArray(st?.done) ? st.done : [];
    if (!done.length) {
      done = commitsSincePreviousHandoff(projectDir, prev, record).map((c, i) => ({
        id: (c.sha || `d${i + 1}`).slice(0, CAPS.ID),
        text: c.subject.slice(0, CAPS.ITEM),
      }));
    }
    const next = pruneFinishedNext(Array.isArray(st?.next) ? st.next : [], progress);
    if (st) record.state = { ...st, done, next };
    const head = git(projectDir, ["rev-parse", "--short=12", "HEAD"]);
    if (head) record.currentHead = head;
    writeFileSync(p, body({ record, facts, standing, done, inFlight: st?.in_flight, next, progress, head }));
    ensureIndexLine(memDir, record.id);
    record.supersededNotes = supersedeDatedNotes(memDir);
    record.currentStatePath = p;
    record.summary = readFirstWith(record.summary, p);
    record.memoryWarning = memoryCapWarning(memDir);
    return p;
  } catch (e) {
    process.stderr.write(`[trantor] handoff current-state skipped: ${e?.message || e}\n`);
    return "";
  }
}

/** In-session progress: one dated line appended to the state file. Creates a skeleton if absent. */
export function appendProgress(projectDir, text, now = new Date()) {
  const memDir = memoryDirectory(projectDir);
  if (!existsSync(memDir)) return false;
  const p = join(memDir, STATE_FILE);
  const stamp = now.toISOString().slice(0, 16).replace("T", " ");
  const line = `- ${stamp} ${String(text).replace(/\s+/g, " ").slice(0, 200)}`;
  let cur = read(p);
  if (!cur) {
    cur = body({ record: { id: "none yet", projectName: basename(projectDir), stamp: 0 }, facts: null })
      .replace(/Written by handoff .*\n/, "No handoff has run yet; this file holds in-session progress only.\n");
  }
  const lines = progressLines(cur);
  if (lines.includes(line)) return false;
  const all = [...lines, line];
  const dropped = all.length > PROGRESS_KEEP ? all.slice(0, all.length - PROGRESS_KEEP) : [];
  const kept = all.slice(-PROGRESS_KEEP);
  let next = cur;
  if (dropped.length) {
    const names = operatorNames();
    if (dropped.some(l => isOperatorAction(l, names))) {
      next = replaceStandingSection(next, mergeStandingFacts(standingFactLines(next), dropped, names));
    }
  }
  const idx = next.indexOf(PROGRESS_HEAD);
  const head = idx >= 0 ? next.slice(0, idx) : `${next.trimEnd()}\n\n`;
  writeFileSync(p, `${head}${PROGRESS_HEAD}\n${kept.join("\n")}\n`);
  if (!INDEX_LINE_RE.test(read(join(memDir, "MEMORY.md")))) ensureIndexLine(memDir, "");
  return true;
}
