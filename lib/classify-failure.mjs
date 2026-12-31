// Failure classification for crew seats (#5868), lifted out of crew-runner.mjs so the rules are
// unit-testable against the real specimens that misfired.
import { readFileSync } from "node:fs";
import { redactKeys } from "./redact.mjs";
import { VERDICTS, cleanExitFailure, matchFailure } from "./failure-rules.mjs";

export {
  BILLING_RE, OWN_OUTPUT_ANSWER_MIN, PERMISSION_RE, PERMISSION_TAIL, cleanExitFailure, modelAccessDenied,
  permissionRejection, permissionTool, providerRejected, quotaEvidence, quotaWindow,
} from "./failure-rules.mjs";

/** Prompt lines (≥40 chars) echoed back by the CLI are replay, not speech (#6049). Both sides are
 *  normalized (ANSI, whitespace) and a line drops when it contains, is, or shares a ≥40-char run with one. */
const ECHO_RUN = 40;
export function stripPromptEcho(errText, promptText) {
  const text = String(errText || "");
  if (!promptText) return text;
  const norm = (l) => String(l).replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/\s+/g, " ").trim();
  const promptLines = String(promptText).split("\n").map(norm).filter(Boolean);
  if (!promptLines.length) return text;
  const prompts = promptLines.filter(l => l.length >= 40);
  // Whole-prompt normalized text for the short-line VERBATIM check: a short echoed wake fragment has
  // no 40-char run but still reappears byte-for-byte, and must not trip looksLikeAuthDeath (#6110).
  const promptFull = promptLines.join(" ");
  const hasRun = (p, n) => {
    for (let i = 0; i + ECHO_RUN <= p.length; i++) if (n.includes(p.slice(i, i + ECHO_RUN))) return true;
    return false;
  };
  return text.split("\n").filter(line => {
    const n = norm(line);
    if (!n) return true;
    // Short lines: survive unless they are a multi-word fragment (has a space — excludes a bare
    // token like "codex" or "4,387" that trivially co-occurs with unrelated prompt text) that
    // appears verbatim in the prompt. A genuine short CLI error the prompt never mentioned, or a
    // single echoed token, still passes through untouched; a full echoed phrase does not.
    if (n.length < 40) return !(n.includes(" ") && promptFull.includes(n));
    return !prompts.some(p => n.includes(p) || p.includes(n) || hasRun(p, n));
  }).join("\n");
}

/** #7752/#7099: what a CUT turn's exit says about WHY the CLI died. 141 is 128+13 — SIGPIPE (the
 *  sweep ends a CLI holding the turn's pipes), 137 is 128+9 — SIGKILL (the sweep's `kill -KILL`),
 *  143 is 128+15 — SIGTERM (a DIRECT `kill` of the pid, #11360). Any is the ledger's cut signal;
 *  any other exit is not a signal. */
export function cutSignalFor(exit) {
  const n = Number(exit);
  return n === 141 ? "SIGPIPE" : n === 137 ? "SIGKILL" : n === 143 ? "SIGTERM" : "";
}

/** #7752: the verdict line for a SILENT cut — a turn that put bytes on neither stream and
 *  advanced no transcript for the whole watchdog window, ended by the runner at the window
 *  instead of the box. Named here so the drill pins the exact string the ledger carries. */
export function stallVerdict() {
  return "classified stalled because no bytes on either stream and no transcript advance for the whole watchdog window";
}

// ---- the hollow turn (#7759): exit 0, no worktree change, no substantive output ---------------
// A CLI banner is bytes on a stream, not work. ANSI stripped, a line is CHROME when it is a pure
// separator, decorative box/block art, or a label a CLI prints about itself (session, model,
// provider, workdir, version, tokens) — metadata about the run, never the run's answer.
const BANNER_RE = /[\u2500-\u257F\u2580-\u259F\u25A0-\u25FF]/;
const SEPARATOR_RE = /^[-=*_~.#]{3,}$/;
const CHROME_LABEL_RE = /^(?:session|model|provider|workdir|directory|version|tokens|thinking|truncating|truncated|hint|tip|ctrl|openai|opencode|codex|claude|gemini|kimi|deepseek|glm|qwen|dsh)\b/i;
export const SUBSTANTIVE_MIN = 120;

/** Whether the CLI's echo-stripped output carries anything beyond banner and hook noise: the
 *  surviving signal lines must total at least SUBSTANTIVE_MIN chars — a sentence or two. A real
 *  answer clears this easily; a banner contributes nothing once its chrome is dropped (#7759). */
export function substantiveOutput(ownText) {
  const lines = String(ownText || "").replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").split("\n").map(l => l.trim()).filter(Boolean);
  const signal = lines.filter(l => !BANNER_RE.test(l) && !SEPARATOR_RE.test(l) && !CHROME_LABEL_RE.test(l));
  return signal.join("\n").length >= SUBSTANTIVE_MIN;
}

const CLEAN_EXIT = {
  auth: " in the CLI's own short output", exhausted: " in the CLI's own output on a clean exit",
  "permission-rejected": " on a clean exit", refused: " on a clean exit",
};

/** The one-line verdict the seat's jsonl carries (#5868): the reason and the evidence for it. */
export function verdictFor(realExit, effExit, emptyOutput, ownText, emptyTurn = false, cut = false, realWork = false) {
  const clean = realExit === 0 && !emptyOutput ? cleanExitFailure(ownText, realWork) : null;
  if (clean) return `classified ${clean.reason} because ${clean.matched}${CLEAN_EXIT[clean.reason] || ""}`;
  if (realExit === 0 && effExit === 0) {
    return emptyTurn
      ? "classified empty-turn because exit 0 with no worktree change, no substantive output, no bus activity"
      : "classified success because exit 0 with CLI output";
  }
  const { reason, matched, stderrTail, window } = classifyFailure(realExit || effExit, ownText, emptyOutput, emptyTurn, cut);
  return `classified ${reason}${window ? ` (${window})` : ""} because ${matched}${stderrTail ? `\nredacted stderr tail:\n${stderrTail}` : ""}`;
}

/** #19201: the ledger's words for a turn that did its work and printed nothing. */
export function silentVerdict(left) {
  return `classified success because exit 0, finished without a closing word: ${left}`;
}

/** #9724/#8234: a usage record that RESOLVED (the #8234 lookup found the session's record) to all
 *  zeros means no model work happened. Null usage — the CLI prints none and keeps none — stays
 *  unknown and is never failure. */
export function usageSaysNoWork(usage) {
  const vals = Object.values(usage || {});
  return vals.length > 0 && vals.every(v => Number(v) === 0);
}

/** The verdict line for a resolved-zero-usage turn — named here so the drill pins the string. */
export function zeroUsageVerdict(output = "") {
  const base = "classified zero-usage because the session usage record resolved to all zeros — no model work happened";
  // #14850: a provider that refuses the model (opencode: "Error: Access to model denied") exits 0
  // with zero usage; the refusal line is the reason, so the verdict carries it.
  const said = String(output || "").split("\n")
    .map(line => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").trim())
    .filter(line => /^error:\s*\S/i.test(line)).at(-1);
  return said ? `${base}; the CLI said: ${said.replace(/^error:\s*/i, "").slice(0, 200)}` : base;
}

/** #10197: the verdict line for a card-bound turn that DELIVERED NOTHING — exit 0 with output but
 *  no new commit since turn start and the card unmoved (the example-project-e specimen: 48s, prose, card still
 *  todo, announced done). Named here so the drill pins the string. */
export function noDeliveryVerdict(card, status) {
  return `classified no-delivery because exit 0 with no new commit and card #${card} still ${status}`;
}

export function failureStderrTail(errText) {
  const tail = redactKeys(String(errText || "")).trim().split("\n").slice(-40).join("\n");
  return tail.slice(-8000);
}

/** Classify one failed turn: { reason, scope, next, matched }. An unmatched error also returns its
 *  redacted stderr tail for the telemetry row and card note (#14662). `cut` is the runner's box/stall
 *  marker: only under it does 137 read as the sweep's SIGKILL (#7099). */
export function classifyFailure(exit, errText, emptyOutput = false, emptyTurn = false, cut = false) {
  return matchFailure({ exit: Number(exit), text: errText, emptyOutput, emptyTurn, cut })
    || { reason: "crashed", ...VERDICTS.crashed, matched: `exit ${exit} with no known failure pattern`, stderrTail: failureStderrTail(errText) };
}

/** Read the prompt file if it exists (the turn prompt the CLI may echo into its transcript). */
export function readPromptText(pf) {
  try { return readFileSync(pf, "utf8"); } catch { return ""; }
}
