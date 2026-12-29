import { liveBrief } from '../lib/live-brief.mjs';
import { RULES_PREFIX, RUNTIME_PREFIX, LESSONS_PREFIX } from '../lib/crew-preamble.mjs';
// Payload composition for crew-runner turn prompts — pure, unit-testable (card #5683).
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

export function capWake(wake, caps = PAYLOAD_CAPS) {
  const list = Array.isArray(wake) ? wake : [];
  const kept = list.slice(-caps.wakeCount);
  const lines = kept.map(m => {
    let body = String(m?.text ?? "");
    // #7063: a work order is context-first, asks-last, so a HEAD cut deleted the instructions (two
    // orders lost their item 2 in one turn). Over the per-message cap keep the head AND the tail with
    // ONE marker line, so a card id, a base: line and the closing asks survive. The cap is per message,
    // never a batch budget (body > wakeMsgChars ⇒ elided > 0, the marker is always true).
    if (body.length > caps.wakeMsgChars) {
      const elided = body.length - caps.wakeHeadChars - caps.wakeTailChars;
      body = body.slice(0, caps.wakeHeadChars)
        + `\n…[${n(elided)} chars of this message elided from the middle]\n`
        + body.slice(-caps.wakeTailChars);
    }
    return `[${m?.from}${m?.to === "all" ? " -> all (mentions you)" : ""}]: ${body}`;
  });
  return { text: lines.join("\n"), kept: kept.length, total: list.length };
}

// ---- FYI broadcast context (context only): keep the last `bcastCount`, cap each body ----
export function capBcast(bcast, caps = PAYLOAD_CAPS) {
  const list = Array.isArray(bcast) ? bcast : [];
  const kept = list.slice(-caps.bcastCount);
  const lines = kept.map(m => {
    let body = String(m?.text ?? "");
    if (body.length > caps.bcastMsgChars)
      body = body.slice(0, caps.bcastMsgChars) + ` …[+${n(body.length - caps.bcastMsgChars)} chars dropped]`;
    return `[${m?.from} -> all]: ${body}`;
  });
  return { text: lines.join("\n"), kept: kept.length, total: list.length };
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
  const secs = sections.map(s => ({ ...s, text: String(s?.text ?? "") }));
  let total = secs.reduce((a, s) => a + s.text.length, 0);
  const dropped = [];
  const trimmable = secs.filter(s => s.trim).sort((a, b) => a.order - b.order);
  for (const s of trimmable) {
    if (total <= caps.totalChars) break;
    if (s.trim === "drop") {
      dropped.push(`${s.name} (${n(s.text.length)} chars dropped)`);
      total -= s.text.length;
      s.text = "";
    } else {
      const rest = total - s.text.length;
      const budget = Math.max(0, caps.totalChars - rest);
      dropped.push(`${s.name} (${n(s.text.length)} → ${n(budget)} chars)`);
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
  return `${RULES_PREFIX}${session} on the trantor crew. Goal: commit and check. End your turn when done; the runner wakes you; never loop relay_wait.
Start: read your card, relay_board with card:<id>, never the whole board. No card in the wake: relay_board with mine:true first, and work your newest one. After long reading, commit WIP.
Branch: your assigned files, on \`seat/<persona>\` only; never create branches, merge or push to main. The runner has already aligned your seat branch to \`base: <sha>\` and saved commits to harvest/<card>. Never \`git reset\`, \`rebase\` or \`checkout\` your seat branch yourself; use \`trantor sync\`. If HEAD lacks the base, send \`cannot resolve base <sha>\` and move the card to blocked.
Path discipline: build from ${turnDir} with absolute paths; scratch goes in its .agent-bus-out/, never ~/.agent-bus.
Check: run your own test file with a timeout, never the full suite (they collide), and \`node bin/slop-gate.mjs\` if the repo has it. If you start containers or servers, stop them before moving your card to testing and name them in the note.
Finish: doing -> testing, then stop: you never close your own card to done; the orchestrator runs its drill. The note says what you did and \`verified at <sha>\`, or it is flagged HOLLOW. If it breaks: failed, plus a relay_send report (<280 chars).
Ask, never invent a missing fact: relay_ask(<card>, <question>) holds the card until the answer. On unclear or conflicting Capture tickets, ask your orchestrator via relay_ask. Never assume. Only the orchestrator asks the recorder. Message other sessions yourself, never through a human.
Limits: act only in ${proj}; another project needs the operator's \`trantor policy link\`. Leave the installed app, production, provider logins and \`trantor up/down/open/swap\` alone. No keys or tokens in messages, cards or commits.${liveBrief(liveStatus) ? `\n${liveBrief(liveStatus)}` : ""}`;
}

// The lean preamble, after Freehand's prompt (arXiv 2612.02442, App. B): describe the runtime, prescribe
// no workflow, keep only what a machine checks or what loses work when broken (`verified at <sha>`, the
// seat branch, the project line, the shared-machine test boundary no heavy-gate shim covers for a node
// suite, stopping what the seat started). The doc lists what was dropped and why.
export function leanRules({ session = "", turnDir = "", proj = "", liveStatus } = {}) {
  return `${RUNTIME_PREFIX}${session}, a seat on the trantor crew for project ${proj}, working in ${turnDir}. A runner wakes you on each message. Work until you end your turn. Nothing else is decided for you: how you approach the task, what you read, how you verify it and how you use your context are yours to manage.

Your work is a card on the hub board. relay_board with card:<id> reads it (mine:true lists your cards when a wake names none). relay_task_move with a note records progress: move the card to testing once your work is committed and checked, with a note saying what you did and \`verified at <sha>\`; the orchestrator closes it. relay_send reaches another session. relay_ask(<card>, <question>) blocks until answered. On unclear or conflicting Capture tickets, ask your orchestrator via relay_ask. Never assume. Only the orchestrator asks the recorder.

Boundaries the host holds: commit on your seat branch only. The runner already aligned it to the contract's \`base: <sha>\` and saved unharvested commits, so never reset, rebase or check it out yourself. Never act in a project other than ${proj}. Seats share this machine and full test suites collide, so run the tests for what you changed. Stop any container or server you start before you end your turn.`;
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
