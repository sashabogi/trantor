import { liveBrief } from '../lib/live-brief.mjs';
import { RULES_PREFIX, RUNTIME_PREFIX, LESSONS_PREFIX } from '../lib/crew-preamble.mjs';
import { mkdirSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';
// Payload composition for crew-runner turn prompts (card #5683).
// A fresh codex seat burned 306k tokens re-feeding the FULL lessons block plus an unbounded
// broadcast backlog every turn, so every section here is capped and the assembled prompt has ONE
// hard total cap with a visible truncation notice; below the caps the output is byte-identical.

export const PAYLOAD_CAPS = Object.freeze({
  wakeCount: 10,       // direct/@mention messages in one turn; the rest wait for the next (nextWakes)
  wakeMsgChars: 2000,  // per-message body cap (the hub caps card notes at 2000 too)
  wakeHeadChars: 1200, // #7063: over the per-message cap, keep the head…
  wakeTailChars: 700,  // #7063: …AND the tail — a work order is asks-last, the instructions live there
  bcastCount: 10,      // FYI broadcast context: keep the last ~10
  bcastMsgChars: 1000,
  lessonsCount: 15,    // top ~15 lessons, ranked by relevance to this turn's trigger
  lessonsChars: 16000,
  totalChars: 40000,   // ONE hard total cap for the whole prompt
});

const WORD_RE = /[a-z0-9]{4,}/g;
const n = v => Number(v).toLocaleString("en-US");

// ---- wake messages (the task) ----
/// The messages one turn takes on: the oldest `wakeCount`, so what is not shown stays owed for the next turn. An answer
/// the seat waited for always comes along with the work it belongs to.
export function nextWakes(queue, answerId = 0, caps = PAYLOAD_CAPS) {
  const first = queue.slice(0, caps.wakeCount);
  const answer = answerId && queue.length > caps.wakeCount && queue.slice(caps.wakeCount).find(m => m.id === answerId);
  return answer ? [...first.slice(0, -1), answer] : first;
}

// Text is not regenerable build output: the disk cleaner keeps these .txt files,
// including during another card's cleanup and at critical pressure. Stable names
// reuse the same copy on redelivery; a failed write must never produce a pointer.
function saveMessage(message, body, turnDir) {
  const out = resolve(turnDir, '.agent-bus-out');
  const dir = join(out, 'wake-messages');
  for (const path of [out, dir]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    if (!lstatSync(path).isDirectory() || lstatSync(path).isSymbolicLink())
      throw new Error(`Message archive is not a real directory: ${path}`);
  }
  // Projects need not already ignore .agent-bus-out; messages must never dirty a
  // seat checkout or get swept into a WIP commit with the user's source files.
  writeMessageFile(join(dir, '.gitignore'), '*\n');
  const digest = createHash('sha256').update(JSON.stringify([message?.id, message?.from, message?.to, body])).digest('hex');
  const id = Number.isSafeInteger(message?.id) && message.id > 0 ? message.id : 'local';
  const path = join(dir, `message-${id}-${digest}.txt`);
  writeMessageFile(path, body);
  return path;
}

function writeMessageFile(path, body) {
  try { writeFileSync(path, body, { encoding: 'utf8', flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST' || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()
      || readFileSync(path, 'utf8') !== body) throw error;
  }
}

export function wakeSizeNotice(text, caps = PAYLOAD_CAPS) {
  const length = String(text ?? '').length;
  return length > caps.wakeMsgChars
    ? `\nLong message (${n(length)} characters; seat wake cap ${n(caps.wakeMsgChars)}). A seat runner saves the whole text in its worktree's .agent-bus-out and names that file in the preview. The seat must read it before acting.`
    : '';
}

export function capWake(wake, caps = PAYLOAD_CAPS, turnDir = '') {
  const list = Array.isArray(wake) ? wake : [];
  const kept = list.slice(-caps.wakeCount);
  const messages = [];
  let end = 0;
  const lines = kept.map(m => {
    let body = String(m?.text ?? "");
    // Save even short messages: the overall prompt cap can also cut the wake section.
    const path = turnDir ? saveMessage(m, body, turnDir) : '';
    const original = body;
    // #7063: a work order is context-first, asks-last, so a HEAD cut deleted the instructions (two
    // orders lost their item 2 in one turn). Over the per-message cap keep the head AND the tail with
    // ONE marker line, so a card id, a base: line and the closing asks survive. The cap is per message,
    // never a batch budget (body > wakeMsgChars ⇒ elided > 0, the marker is always true).
    if (body.length > caps.wakeMsgChars && path) {
      const elided = body.length - caps.wakeHeadChars - caps.wakeTailChars;
      body = body.slice(0, caps.wakeHeadChars)
        + `\n…[${n(elided)} chars elided. Read the whole message before acting: ${JSON.stringify(path)}]\n`
        + body.slice(-caps.wakeTailChars);
    }
    const line = `[${m?.from}${m?.to === "all" ? " -> all (mentions you)" : ""}]: ${body}`;
    end += line.length;
    messages.push({ end, shortened: body !== original, path, label: `Message ${m?.id ?? '(local)'} from ${m?.from}: ${JSON.stringify(path)}` });
    end++;
    return line;
  });
  return messageBatch(lines, messages, kept.length, list.length, 'Full bus messages (read these files before acting on a shortened preview):');
}

// ---- FYI broadcast context (context only): keep the last `bcastCount`, cap each body ----
export function capBcast(bcast, caps = PAYLOAD_CAPS, turnDir = '') {
  const list = Array.isArray(bcast) ? bcast : [];
  const kept = list.slice(-caps.bcastCount);
  const messages = [];
  let end = 0;
  const lines = kept.map(m => {
    let body = String(m?.text ?? "");
    const path = turnDir ? saveMessage(m, body, turnDir) : '';
    const original = body;
    if (body.length > caps.bcastMsgChars)
      body = body.slice(0, caps.bcastMsgChars) + (path
        ? ` …[Read the whole message: ${JSON.stringify(path)}]`
        : ` …[+${n(body.length - caps.bcastMsgChars)} chars dropped]`);
    const line = `[${m?.from} -> all]: ${body}`;
    end += line.length;
    messages.push({ end, shortened: body !== original, path, label: `Message ${m?.id ?? '(local)'} from ${m?.from}: ${JSON.stringify(path)}` });
    end++;
    return line;
  });
  return messageBatch(lines, messages, kept.length, list.length, 'Full context messages:');
}

function messageFiles(heading, messages) {
  const files = messages.filter(m => m.path).map(m => m.label);
  return files.length ? `\n${heading}\n${files.join('\n')}\n` : '';
}

function messageBatch(lines, messages, kept, total, heading) {
  return { text: lines.join('\n'), kept, total, messages, heading,
    filesText: messageFiles(heading, messages.filter(m => m.shortened)) };
}

// ---- lessons: top `lessonsCount` ranked by word overlap with this turn's trigger, then char-capped.
// No trigger (kickoff/pulse) → no signal to rank on, so original order stands.
export function pickLessons(lessons, trigger = "", caps = PAYLOAD_CAPS) {
  const list = Array.isArray(lessons) ? lessons.filter(Boolean) : [];
  if (!list.length) return { text: "", kept: 0, total: 0 };
  const tw = new Set(String(trigger).toLowerCase().match(WORD_RE) || []);
  const ranked = list
    .map((l, i) => {
      const words = String(l?.text || "").toLowerCase().match(WORD_RE) || [];
      let score = 0;
      for (const w of words) if (tw.has(w)) score++;
      return { l, i, score };
    })
    .sort((a, b) => b.score - a.score || a.i - b.i)
    .slice(0, caps.lessonsCount)
    .sort((a, b) => a.i - b.i);
  let budget = caps.lessonsChars;
  const lines = [];
  for (const { l } of ranked) {
    const line = `- [${l?.scope}] ${l?.text}`;
    if (line.length > budget) continue;   // doesn't fit — a shorter one may
    budget -= line.length + 1;
    lines.push(line);
  }
  if (!lines.length) return { text: "", kept: 0, total: list.length };
  return {
    text: `\n\n${LESSONS_PREFIX}\n` + lines.join("\n"),
    kept: lines.length,
    total: list.length,
  };
}

// ---- one composer, one hard total cap ----
// sections: [{ name, text, trim?, order? }] joined in order. `trim: "drop"` removes the whole
// section when over `totalChars` (lowest `order` first); `trim: "truncate"` cuts it to the remaining
// budget; no `trim` = the runner-authored frame, never touched. A visible notice names every trim.
export function composePrompt(sections, caps = PAYLOAD_CAPS) {
  const selected = new Set();
  const batches = sections.filter(s => s.messages?.messages.length);
  for (const s of batches) for (const m of s.messages.messages)
    if (m.path && m.shortened) selected.add(m);
  // Adding file pointers can itself push another message past the total cap.
  // Selection only grows, so this settles after at most one pass per message.
  for (;;) {
    const filesText = batches.map(s => messageFiles(s.messages.heading,
      s.messages.messages.filter(m => selected.has(m)))).join('');
    const built = composeSections([...sections, ...(filesText ? [{ name: 'messageFiles', text: filesText }] : [])], caps);
    let added = false;
    for (const s of batches) {
      const offset = s.text.indexOf(s.messages.text);
      const retained = built.retained[sections.indexOf(s)];
      for (const m of s.messages.messages) {
        if (m.path && !selected.has(m) && offset + m.end > retained) {
          selected.add(m);
          added = true;
        }
      }
    }
    if (!added) {
      delete built.retained;
      return built;
    }
  }
}

function composeSections(sections, caps) {
  const secs = sections.map(s => ({ ...s, text: String(s?.text ?? "") }));
  let total = secs.reduce((a, s) => a + s.text.length, 0);
  const retained = secs.map(s => s.text.length);
  const dropped = [];
  const trimmable = secs.filter(s => s.trim).sort((a, b) => a.order - b.order);
  for (const s of trimmable) {
    if (total <= caps.totalChars) break;
    if (s.trim === "drop") {
      dropped.push(`${s.name} (${n(s.text.length)} chars dropped)`);
      total -= s.text.length;
      s.text = "";
      retained[secs.indexOf(s)] = 0;
    } else {
      const rest = total - s.text.length;
      const budget = Math.max(0, caps.totalChars - rest);
      dropped.push(`${s.name} (${n(s.text.length)} → ${n(budget)} chars)`);
      retained[secs.indexOf(s)] = budget;
      s.text = s.text.slice(0, budget) + " …[truncated — payload hit the hard cap]";
      total = rest + s.text.length;
    }
  }
  const prompt = secs.map(s => s.text).join("")
    + (dropped.length
      ? `\n\n[PAYLOAD TRUNCATED: hard cap ${n(caps.totalChars)} chars — ${dropped.join("; ")}.]`
      : "");
  return {
    prompt,
    retained,
    sections: secs.map(s => ({ name: s.name, chars: s.text.length })),
    truncated: dropped.length > 0,
    dropped,
  };
}

// ---- the seat contract variant ----
// TRANTOR_LEAN_CONTRACT: unset or an off word keeps the full RULES and lessons, byte for byte; an on
// word makes every seat lean; anything else is a comma list of personas or agents, so one twin of a
// pair runs lean for the A/B while the other stays full.
export const LEAN_CONTRACT_ENV = "TRANTOR_LEAN_CONTRACT";
const LEAN_ALL = new Set(["1", "on", "true", "yes", "all", "lean", "*"]);
const LEAN_OFF = new Set(["", "0", "off", "false", "no", "full"]);

export function contractVariant(value, { persona = "", agent = "" } = {}) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (LEAN_OFF.has(raw)) return "full";
  if (LEAN_ALL.has(raw)) return "lean";
  const names = raw.split(",").map(s => s.trim()).filter(Boolean);
  return names.includes(String(persona).toLowerCase()) || names.includes(String(agent).toLowerCase()) ? "lean" : "full";
}

// The full seat rules. No card numbers in the text: a model read "newest one (#7763)" as its card (#15738).
export function seatRules({ session = "", turnDir = "", proj = "", liveStatus } = {}) {
  return `${RULES_PREFIX}${session} on the trantor crew. Goal: commit and check. End your turn when done; never loop relay_wait.
Start: read your card, relay_board with card:<id>, never the whole board. No card in the wake: relay_board with mine:true first, and work your newest one. After long reading, commit WIP.
Branch: your assigned files, on \`seat/<persona>\` only; never create branches, merge or push to main. The runner has already aligned your seat branch to \`base: <sha>\` and saved commits to harvest/<card>. Never \`git reset\`, \`rebase\` or \`checkout\` your seat branch yourself; use \`trantor sync\`. If HEAD lacks the base, send \`cannot resolve base <sha>\` and move the card to blocked.
Path discipline: build from ${turnDir} with absolute paths; scratch goes in its .agent-bus-out/, never ~/.agent-bus.
Check: run your own test file with a timeout, never the full suite (they collide), and \`node bin/slop-gate.mjs\` if the repo has it. If you start containers or servers, stop them before moving your card to testing and name them in the note.
Cleanup: idle builds and released simulators go; personal files and named results stay.
Finish: doing -> testing, then stop: you never close your own card to done; the orchestrator runs its drill. Note what changed and \`verified at <sha>\`, or HOLLOW. If it breaks: failed, plus a relay_send report (<280 chars).
Ask, never invent a missing fact: relay_ask(<card>, <question>) holds the card until the answer. On unclear or conflicting Capture tickets, ask your orchestrator via relay_ask. Never assume. Only the orchestrator asks the recorder. Message peers.
Limits: act only in ${proj}; another project needs the operator's \`trantor policy link\`. Leave the installed app, production, provider logins and \`trantor up/down/open/swap\` alone. No keys or tokens in messages, cards or commits.${liveBrief(liveStatus) ? `\n${liveBrief(liveStatus)}` : ""}`;
}

// The lean preamble, after Freehand's prompt (arXiv 2612.02442, App. B): describe the runtime, prescribe
// no workflow, keep only what a machine checks or what loses work when broken (`verified at <sha>`, the
// seat branch, the project line, the shared-machine test boundary no heavy-gate shim covers for a node
// suite, stopping what the seat started). The doc lists what was dropped and why.
export function leanRules({ session = "", turnDir = "", proj = "", liveStatus } = {}) {
  return `${RUNTIME_PREFIX}${session}, a seat on the trantor crew for project ${proj}, working in ${turnDir}. A runner wakes you. Nothing else is decided for you: choose your approach, reading, checks and context use.

Your work is a card on the hub board. relay_board with card:<id> reads it (mine:true lists your cards when a wake names none). relay_task_move with a note records progress: move the card to testing once your work is committed and checked, with a note saying what you did and \`verified at <sha>\`; the orchestrator closes it. relay_send reaches another session. relay_ask(<card>, <question>) blocks until answered. On unclear or conflicting Capture tickets, ask your orchestrator via relay_ask. Never assume. Only the orchestrator asks the recorder.

Boundaries the host holds: commit on your seat branch only. The runner already aligned it to the contract's \`base: <sha>\` and saved unharvested commits, so never reset, rebase or check it out yourself. Never act in a project other than ${proj}. Seats share this machine and full test suites collide, so run the tests for what you changed. Stop any container or server you start before you end your turn. Trantor cleans idle builds and released simulators; personal files and named results stay.`;
}

// One place decides a turn's preamble. "full" returns the caller's rules and pickLessons(...) unchanged,
// so the default turn is byte-identical to the old composition; "lean" swaps in leanRules(...) and drops
// the lessons. A RUNNER_RULES override (the duty seat's doctrine) always wins over the lean text.
export function seatContract({ variant = "full", rules = "", override = false, lessonsRaw = [], trigger = "", seat = {}, caps = PAYLOAD_CAPS } = {}) {
  if (variant !== "lean") return { rulesText: rules, lessons: pickLessons(lessonsRaw, trigger, caps) };
  return { rulesText: override ? rules : leanRules(seat), lessons: null };
}

// ---- the integration head (#7754): one `base: <sha>` line on every contract. A seat starts its
// branch at that sha, never at origin/main, which trails the orchestrator's unpushed integration.
// #15901: contracts name the base mid-line ("Contract #N (medium), base: <sha>."), not only on its own line.
// A word that merely ends in "base:" (rebase:, database:) is not a base.
const BASE_LINE_RE = /(?:^|[\s,;(])base:\s*([0-9a-f]{7,40})\b/im;
export const baseLine = (sha) => (sha ? `base: ${sha}` : "");
// The newest wake message naming a base wins: an orchestrator's explicit head outranks local main.
export function contractBase(wake) {
  const list = Array.isArray(wake) ? wake : [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = String(list[i]?.text ?? "").match(BASE_LINE_RE);
    if (m) return m[1];
  }
  return "";
}

// Card logs are append-only. Only the contract sender and registered project lead can pin a base.
export function cardContractBase(log, { sender, orchestrator, session }) {
  const authors = new Set([sender, orchestrator].filter(by => by && by !== session));
  return contractBase((Array.isArray(log) ? log : []).filter(note => authors.has(note?.by)));
}
