// #17851: what a finished card's check means and what happens next. Pure: no files, no hub, no processes.
import { hasContractText } from "../turn-policy.mjs";
import { redactKeys } from "../redact.mjs";
import { redact } from "../scrub.mjs";

export const CHECKS_KIND = "checks";
export const MAX_ROUNDS = 3;
export const GATE_MAX = 500;
export const WAKE_MAX = 2000;   // the runner cuts the middle out of a longer wake message
const SUMMARY_MAX = 160;

/// Everything that leaves the machine or lands in a file goes through both lists of key shapes.
export const clean = text => redact(redactKeys(String(text ?? "")));

/// The card's check as one command line. A command that is too long is refused, never cut:
/// half a command is a different command.
export function readGate(value) {
  if (value === null || value === undefined) return { gate: "" };
  if (Object(value) === value) return { error: "the check must be one command line" };
  const gate = String(value).trim();
  if (/[\r\n\0]/.test(gate)) return { error: "the check must be one command line" };
  if (gate.length > GATE_MAX) return { error: `the check is ${gate.length} characters long, the most is ${GATE_MAX}` };
  // It would be stored on the card and repeated in every result.
  if (clean(gate) !== gate) return { error: "the check holds something that looks like a key or token, so it is not stored" };
  return { gate };
}

/// Green, red, or a reason the run says nothing about the work. Only a red counts as a round.
export function judgeRun(run) {
  const unclear = reason => ({ outcome: "unclear", reason });
  if (run.stopped) return { outcome: "stopped", reason: run.stopped };
  if (run.startError) return unclear(`the check could not start: ${run.startError}`);
  if (run.timedOut) return unclear(`the check did not finish in ${minutes(run.limitMs)} and was stopped`);
  if (run.tooLarge) return unclear("the check wrote too much output and was stopped");
  if (run.code === 0) return { outcome: "green", exit: 0 };
  const output = String(run.output || "");
  if (run.diskLow && /ENOSPC|No space left on device/i.test(output)) return unclear("the disk is full");
  if (run.signal === "SIGKILL" || run.code === 137 || /JavaScript heap out of memory/.test(output)) {
    return unclear("the check was killed, most likely for using too much memory");
  }
  // Asked to stop by somebody: a shutdown, another tool, a person. Not by this loop, that is above.
  if (["SIGTERM", "SIGINT", "SIGHUP"].includes(run.signal) || [129, 130, 143].includes(run.code)) {
    return unclear("the check was stopped from outside");
  }
  if (run.code === 126 || run.code === 127) return unclear(`the check could not start: ${lastLine(output) || `exit ${run.code}`}`);
  return { outcome: "red", exit: run.code ?? `signal ${run.signal}` };
}

export function minutes(ms) {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.max(1, Math.round(ms / 1000))} seconds`;
}

// Terminal colours start with the escape character, 27.
const COLOUR = new RegExp(String.fromCharCode(27) + "\\[[0-9;?]*[A-Za-z]", "g");
const plain = text => clean(String(text || "").replace(COLOUR, "").replace(/\r/g, ""));
const lastLine = text => plain(text).split("\n").map(l => l.trim()).filter(Boolean).at(-1)?.slice(0, SUMMARY_MAX) || "";

/// The line a test run ends with, such as "12 passed, 1 failed". Empty when the output has none.
export function countsLine(output) {
  const lines = plain(output).split("\n").map(l => l.trim());
  const direct = lines.findLast(l => /\b\d+\s+(?:tests?\s+|checks?\s+)?(?:pass(?:ed|ing)?|fail(?:ed|ures?|ing)?|green|red)\b/i.test(l));
  if (direct) return direct.slice(0, SUMMARY_MAX);
  const tap = word => lines.findLast(l => new RegExp(`^\\W*${word} \\d+$`).test(l))?.replace(/^\W+/, "");
  return [tap("pass"), tap("fail")].filter(Boolean).join(", ");
}

/// The part of the output that helps to fix it: failing lines from further up, then the end.
/// A "base: <sha>" in it would move the seat's branch, so that spelling is broken up.
export function usefulEnd(output, max) {
  const text = plain(output).replace(/base:(\s*[0-9a-f]{7,40}\b)/gi, "base =$1").trimEnd();
  if (text.length <= max) return text;
  const failMax = Math.floor(max / 3);
  const cut = text.slice(-(max - failMax - 5));
  const tail = cut.slice(cut.indexOf("\n") + 1);
  let failing = "";
  for (const line of text.slice(0, text.length - tail.length).split("\n")) {
    if (!/✗|\bFAIL|\bnot ok\b|Error:/.test(line)) continue;
    if (failing.length + line.length + 1 > failMax) break;
    failing += line + "\n";
  }
  return `${failing}...\n${tail}`;
}

const TEST_FILE = /(^|\/)(tests?|__tests__|spec)\/|(^|\/)test[-_][^/]*$|[._-](test|spec)\.[^/]+$/i;
const RUNS_SCRIPTS = /\b(npm|pnpm|yarn|npx)\b/;

/// G5: files the work changed that the check itself is made of. Said, never judged.
export function changedCheckFiles(changed, gate) {
  const named = gate.split(/[\s"';&|()=]+/).map(t => t.replace(/^\.\//, "").replace(/\/$/, "")).filter(Boolean);
  return changed.filter(file => TEST_FILE.test(file)
    || (RUNS_SCRIPTS.test(gate) && /(^|\/)package\.json$/.test(file))
    || named.some(name => file === name || file.startsWith(name + "/")));
}

const idOf = message => Number(message?.id) || 0;

/// Which contract this turn worked for. A running loop only starts over for a new work order;
/// a plain remark from the assigner keeps the rounds. Without a loop the newest message is it.
export function contractOf(messages, session, loop) {
  const others = messages.filter(m => m && m.kind !== CHECKS_KIND && m.from !== session);
  const orders = loop ? others.filter(m => m.kind === "contract" || hasContractText(m.text)) : others;
  const newest = Math.max(0, ...orders.map(idOf));
  const carried = Math.max(0, ...messages.filter(m => m?.kind === CHECKS_KIND).map(m => Number(m.contract) || 0));
  const current = Math.max(loop?.contract || 0, carried);
  return newest > current ? { contract: newest, fresh: true } : { contract: current, fresh: false };
}

const ROUND = /^checks failed at [0-9a-f]+ \(round (\d+) of \d+, contract (\d+)\)/;

/// When somebody other than the seat last moved the card: that ends the loop before it. The hub
/// putting a quiet card on stale and taking it back is housekeeping, not a decision.
export function movedByOthersAt(task, session) {
  const moves = (task?.history || []).filter(h => h.by && h.by !== session && h.from
    && h.by !== "reaper" && h.to !== "stale" && h.from !== "stale");
  return Math.max(0, ...moves.map(h => Number(h.ts) || 0));
}

/// Rounds already used. The seat's machine and the card log both keep them; the higher number wins,
/// so an edited local file cannot buy more rounds.
export function roundsUsed({ local = [], task, contract, since = 0 }) {
  const logged = (task?.log || []).filter(e => Number(e.ts) > since).map(e => ROUND.exec(String(e.text || "")))
    .filter(m => m && Number(m[2]) === contract).map(m => Number(m[1]));
  return Math.max(0, local.filter(r => r.at > since).length, ...logged);
}

const short = sha => String(sha || "").slice(0, 7);
const listed = files => files.slice(0, 5).join(", ") + (files.length > 5 ? ` and ${files.length - 5} more` : "");

/// Facts that go with every result.
export function facts({ baseRed, uncommitted = [], checkFiles = [], left = [] }) {
  const out = [];
  if (baseRed) out.push("Before this work the check failed too, which is normal for a new check.");
  if (uncommitted.length) out.push(`Not in the commit, so not checked: ${listed(uncommitted)}.`);
  if (checkFiles.length) out.push(`The work also changed files the check is made of: ${listed(checkFiles)}.`);
  if (left.length) {
    const names = left.slice(0, 5).map(p => `process ${p.pid} (${p.command})`).join(", ");
    out.push(`Still running, perhaps from a check, please look: ${names}.`);
  }
  return out;
}

const result = r => `exit ${r.exit}${r.counts ? ` (${r.counts})` : ""}`;

export function cardNote({ kind, round, contract, r, gate, reason }) {
  const head = {
    green: `checks passed at ${short(r.sha)}`,
    red: `checks failed at ${short(r.sha)} (round ${round} of ${MAX_ROUNDS}, contract ${contract})`,
    unclear: `checks could not judge ${short(r.sha)}: ${reason}`,
  }[kind];
  const end = kind === "red" ? [`End of the output:\n${usefulEnd(r.output, 700)}`] : [];
  return clean([head, `Command: ${gate}`, ...(kind === "unclear" ? [] : [`Result: ${result(r)}`]), ...facts(r),
    ...(kind === "green" ? ["Passing checks is not a review."] : []), ...end].join("\n"));
}

/// The message that wakes the same seat with its own red result.
export function seatText({ card, round, r, gate, logFile }) {
  const head = [`#${card}: the card's checks failed on your commit ${short(r.sha)}, `
    + `round ${round} of ${MAX_ROUNDS}. This message is automatic.`,
    `Command: ${gate}`, `Result: ${result(r)}`, ...facts(r),
    `Fix the cause, commit it on your branch and move #${card} back to testing. The checks then run again on the new commit.`,
    ...(logFile ? [`Full output: ${logFile}`] : []), "End of the output:"].join("\n");
  return clean(`${head}\n${usefulEnd(r.output, WAKE_MAX - head.length - 20)}`);
}

/// Today's done message. With no words about checks it is byte for byte what it always was.
export function doneText({ session, secs, asked, checks = "" }) {
  const said = checks ? ` · ${checks}` : "";
  return `✅ done on ${session} (exit 0, ${secs}s)${said} · asked: "${asked}" · check the board card and the files for what changed`;
}

export function greenWords(r) {
  const extra = facts(r).join(" ");
  return `checks passed at ${short(r.sha)}, ${result(r)}${extra ? `. ${extra}` : ""}`;
}

export function gaveUpText({ session, card, rounds, gate, r, asked }) {
  const rows = rounds.map((x, i) => `${i + 1}. ${short(x.sha)} exit ${x.exit}${x.counts ? ` (${x.counts})` : ""}`);
  return clean([`⛔ #${card}: the checks failed ${MAX_ROUNDS} times on ${session}. `
    + `The card is in failed and the seat is not woken again.`,
    `Command: ${gate}`, ...rows, ...facts(r), `asked: "${asked}"`].join("\n"));
}

/// The hub said no, so the card is not where the loop needs it and the seat is not woken.
export function refusedText({ session, card, refused, round, gate, r, asked }) {
  return clean([`⚠ #${card}: the checks failed on ${session} in round ${round}, and the hub refused to move the card: ${refused}.`
    + " The seat is not woken. Move the card or send it again.",
    `Command: ${gate}`, `Result: ${result(r)}`, ...facts(r), `asked: "${asked}"`].join("\n"));
}

export function unclearText({ session, card, reason, gate, r, asked }) {
  return clean([`⚠ #${card}: ${session} finished, but its checks say nothing about the work: ${reason}. The card stays in testing.`,
    `Command: ${gate}`, ...facts(r), `asked: "${asked}"`].join("\n"));
}
