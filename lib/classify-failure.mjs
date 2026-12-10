// Failure classification for crew seats (#5868), lifted out of crew-runner.mjs so the rules are
// unit-testable against the real specimens that misfired.
import { readFileSync } from "node:fs";
import { redactKeys } from "./redact.mjs";

export const AUTH_MARKER_RE = /unauthor|401|403|forbidden|invalid[ _-]?api[ _-]?key|authentication? failed|token expired/i;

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

/** A real answer is long; an auth death is a couple of lines. The opencode specimen (#5405)
 *  printed its whole failure in under a hundred characters and produced nothing else. */
export const OWN_OUTPUT_ANSWER_MIN = 400;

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

/** The #5405 rule, refined twice by #5868: exit 0 + an auth-shaped marker means FAILED only when
 *  the CLI's own output is short enough to be JUST the error — and NEVER when the turn did real
 *  work (newCommit, checked by the runner via git): a shipped commit is a live turn, whatever the
 *  captured stream happens to hold. */
export function looksLikeAuthDeath(ownText, realWork = false) {
  if (realWork) return false;
  return String(ownText || "").length < OWN_OUTPUT_ANSWER_MIN && AUTH_MARKER_RE.test(ownText);
}

/** The one-line verdict the seat's jsonl carries (#5868): why the runner judged the turn the way
 *  it did, phrased exactly like the runner's own "classified X because Y" log — so a pane that
 *  scrolls away loses nothing that the telemetry row needs to say. */
export function verdictFor(realExit, effExit, emptyOutput, ownText, emptyTurn = false, cut = false) {
  if (realExit === 0 && effExit === 0) {
    // #9724: the quota family's exit-0 trap — opencode printed the OpenRouter credit error and
    // quit clean, so exit 0 + bytes read as success over a turn where nothing ran. A billing
    // rejection on a clean exit is the provider refusing the turn; a shipped commit is still
    // real work (checked by the runner via git), and it stands above the captured stream.
    const bl = looksLikeBillingDeath(ownText);
    if (bl) return `classified exhausted because ${BILLING_RE.exec(String(ownText || ""))[0]} in the CLI's own output on a clean exit`;
    // #9919: the sandbox family's exit-0 trap — the rejection prints at the TAIL and the runner
    // lifts effExit below; a caller that reaches here un-lifted still names the death.
    const pm = permissionRejection(String(ownText || ""));
    if (pm) return `classified permission-rejected because ${pm} on a clean exit`;
    return emptyTurn
    ? "classified empty-turn because exit 0 with no worktree change, no substantive output, no bus activity"
    : "classified success because exit 0 with CLI output";
  }
  if (realExit === 0 && effExit === 1) {
    if (emptyOutput) return "classified empty-output because exit 0 with no output on either stream";
    // #8778: the exit-0 escalation must not relabel a provider-side rejection as "auth" — codex
    // prints the chatgpt-backend 401 and exits 0, so the real specimen rode this exact path.
    const pr = providerRejected(String(ownText || ""));
    if (pr) return `classified ${pr.reason} because ${pr.matched}`;
    // #9724: the runner's billing escalation rides this branch too — the OpenRouter specimen's
    // credit error must read exhausted here, never fall through to the auth label.
    const bl = String(ownText || "").match(BILLING_RE);
    if (bl) return `classified exhausted because ${bl[0]} in the CLI's own output on a clean exit`;
    // #9919: the lifted permission death lands HERE (the runner raised effExit to 1) — it must
    // name permission-rejected plus the refused path, never the auth label below it.
    const pm = permissionRejection(String(ownText || ""));
    if (pm) return `classified permission-rejected because ${pm} on a clean exit`;
    const m = AUTH_MARKER_RE.exec(String(ownText || ""));
    return `classified auth because ${m ? m[0] : "auth marker"} in the CLI's own short output`;
  }
  const { reason, matched, stderrTail, window } = classifyFailure(realExit, String(ownText || ""), emptyOutput, emptyTurn, cut);
  return `classified ${reason}${window ? ` (${window})` : ""} because ${matched}${stderrTail ? `\nredacted stderr tail:\n${stderrTail}` : ""}`;
}

// ---- the provider-rejected 401 (#8778) ---------------------------------------------------------
// chatgpt.com/backend-api is the ChatGPT-SUBSCRIPTION backend codex hits while logged in with no
// API key stored, so a 401 naming it is OpenAI rejecting its own server-side key — the specimen's
// sk-svcacct key existed in no env file, keychain or process env on the machine.
const REQUEST_ID_RE = /request id:\s*([a-z0-9][a-z0-9-]*)/i;

/** The #8778 rule: a 401 whose url is the chatgpt.com/backend-api endpoint classifies
 *  provider-rejected — the verdict names the request id and steers to waiting or the OpenAI
 *  account, never a re-login. Returns null for any other shape, so a 401 from an API-key
 *  endpoint (or one naming no endpoint) stays "auth". */
export function providerRejected(errText) {
  const t = String(errText || "");
  if (!/\b401\b/.test(t) || !/chatgpt\.com\/backend-api/i.test(t)) return null;
  const rid = (t.match(REQUEST_ID_RE) || [])[1] || "";
  return {
    reason: "provider-rejected",
    matched: `401 from https://chatgpt.com/backend-api${rid ? ` (request id ${rid})` : ""} — OpenAI rejected its own subscription key server-side; wait or check the OpenAI account, logging in again will not help`,
  };
}

// #14850: the account has no access to the pinned model. opencode prints "Error: Access to model
// denied" and exits 0; a retry never helps, a swap to a model the account has does.
const MODEL_ACCESS_RE = /access to (?:the )?model (?:is )?denied|not eligible (?:to|for) (?:use|using) (?:this|the) model|eligible for using the model|do(?:es)? not have access to (?:the )?model/i;
export function modelAccessDenied(errText) {
  const line = String(errText || "").split("\n")
    .map(l => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/^\s*error:\s*/i, "").trim())
    .find(l => MODEL_ACCESS_RE.test(l));
  return line ? { reason: "model-access", matched: line.slice(0, 200) } : null;
}

// ---- the provider billing rejection on a clean exit (#9724) ------------------------------------
// The OpenRouter specimen: opencode printed "This request requires more credits, or fewer
// max_tokens. You requested up to 32000 tokens, but can only afford 16." and exited 0 — the
// runner read exit 0 + bytes as success and posted "✅ done" over a turn where nothing ran.
export const BILLING_RE = /requires more credits|can only afford|http 402|insufficient balance|payment required/i;

/** #9724: a billing rejection on a clean exit is the provider refusing the turn. Same doctrine as
 *  looksLikeAuthDeath: a shipped commit (realWork, checked by the runner via git) is a live turn,
 *  and only output short enough to be JUST the error counts (#9812: a turn that ran `git log` over
 *  58fc5e2 quoted the phrases and parked a healthy kimi). */
export function looksLikeBillingDeath(ownText, realWork = false) {
  if (realWork) return false;
  const t = String(ownText || "");
  return t.length < OWN_OUTPUT_ANSWER_MIN && BILLING_RE.test(t);
}

// ---- the sandbox permission rejection on a clean exit (#9919) -----------------------------------
// The seat reached outside its worktree and opencode auto-rejected the permission, killed the
// turn — and exited 0, so the runner read "success" over a turn that died mid-step (#9919). Both
// deaths print at the TAIL: the turn ends right there, after real work above it.
export const PERMISSION_RE = /rejected permission to use this specific tool call|permission requested: .*?auto-rejecting/i;

/** The judged zone is the TAIL, not the whole capture: a long turn that merely QUOTES the phrase
 *  (a contract, a commit message, this file) has it mid-stream, never at the end where a death
 *  prints — #9812's whole-text answer floor cannot apply, because a dying turn's capture is long. */
export const PERMISSION_TAIL = 600;

const PERMISSION_PATH_RE = /permission requested:\s*\S+\s*\(([^)]*)\);?\s*auto-rejecting/i;

/** The tail's rejection evidence: names the refused path when the auto-reject banner printed one
 *  ("/tmp/w0-base/*"), else the matched phrase. Null when the tail carries no rejection. */
export function permissionRejection(ownText) {
  const tail = String(ownText || "").slice(-PERMISSION_TAIL);
  const m = PERMISSION_RE.exec(tail);
  if (!m) return null;
  const path = (PERMISSION_PATH_RE.exec(tail) || [])[1] || "";
  return path ? `the sandbox auto-rejected permission for ${path}` : m[0];
}

/** #9919/#13945: a trailing rejection ends the turn even when earlier steps committed work.
 *  Judge the TAIL so a phrase quoted mid-stream does not relabel a healthy turn. */
export function looksLikePermissionDeath(ownText) {
  return permissionRejection(ownText) !== null;
}

export function permissionTool(ownText) {
  const tail = String(ownText || "").slice(-PERMISSION_TAIL);
  if (!permissionRejection(tail)) return null;
  return (tail.match(/permission requested:\s*(\S+)/i) || [])[1] || "this specific tool call";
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

// #15489: the multi-day plan walls ("You've reached your weekly (7-day) usage limit"). Only a
// limit-reached phrase counts, so a turn that merely mentions a weekly cadence stays unmatched.
const WEEKLY_LIMIT_RE = /reached your (?:weekly|7-day)(?: \(7-day\))? usage limit|(?:weekly|7-day) (?:usage )?(?:limit|quota) (?:reached|exceeded|exhausted)/i;

/** The spent quota window a failure names: { window: "weekly", matched } or null. */
export function quotaWindow(errText) {
  const m = WEEKLY_LIMIT_RE.exec(String(errText || ""));
  return m ? { window: "weekly", matched: m[0] } : null;
}

/** The provider's own sentence about the spent window, for a park notice (<=200 chars), or "". */
export function quotaEvidence(errText) {
  const text = String(errText || "");
  const m = WEEKLY_LIMIT_RE.exec(text);
  if (!m) return "";
  const line = text.slice(text.lastIndexOf("\n", m.index) + 1).split("\n")[0];
  const from = line.search(/you(?:'|\u2019)ve reached|reached your/i);
  const said = line.slice(Math.max(0, from)).split(/\s+(?=to continue|purchase extra|upgrade your)/i)[0];
  return `weekly window spent: ${redactKeys(said).trim().slice(0, 200)}`;
}

/** Classify one failed turn. `matched` is the logged evidence; an unmatched error also returns its
 *  redacted stderr tail for the telemetry row and card note (#14662). `cut` is the runner's box/stall
 *  marker: only under it does 137 read as the sweep's SIGKILL; otherwise it is an OOM/outside kill
 *  and stays a crash (#7099). */
export function classifyFailure(exit, errText, emptyOutput = false, emptyTurn = false, cut = false) {
  // #5481: silence with a clean exit is a failure shape, not success — see lastEmptyOutput.
  if (emptyOutput) return { reason: "empty-output", matched: "exit 0 with no output on either stream" };
  const t = String(errText || "").toLowerCase();
  if (exit === 127) return { reason: "missing-cli", matched: "exit 127 — command not found" };
  // #7099/#7752: 141 is the box's own signature (SIGPIPE — the sweep ended a CLI still holding
  // the turn's pipes), recorded as the cut signal. The provider's answer never landed, so no
  // quota or crash pattern may match it: a captured "rate-limit" line once parked a silent
  // qwen seat as exhausted on a turn the box itself had killed.
  if (Number(exit) === 141) return { reason: "cut-signal", matched: "exit 141 — SIGPIPE from the time box sweep, not a provider failure" };
  // #7099: 137 is the sweep's `kill -KILL` (#7099's claude specimen: four turns died at exactly
  // TURN_MAX_MS with exit 137, each retried as "crashed"). Only the runner's cut marker proves the
  // box did it, so this rule ranks BELOW the unconditional 141 but REQUIRES `cut`: a bare 137 is
  // an OOM or an outside kill and falls through to the ordinary patterns.
  if (cut && Number(exit) === 137) return { reason: "cut-signal", matched: "exit 137 — SIGKILL from the time box sweep, not a provider failure" };
  // #11360: 143 is 128+15 — SIGTERM, a DIRECT kill of the CLI pid; nothing dies of SIGTERM by
  // accident, so unlike 137 it needs no cut marker, and the bytes the dying CLI had already
  // printed (the specimen's tail tripped AUTH_MARKER_RE) say nothing about why the turn ended.
  // Ranks with the other signal exits; "killed" is deliberately not a parking reason.
  if (Number(exit) === 143) return { reason: "killed", matched: "exit 143 — SIGTERM, a deliberate kill of the CLI process, not a provider failure" };
  // #5684: a provider BACKEND failure is not quota — it wants retry/swap, not a window wait.
  // The specimen (#5683): codex's "unexpected status 404 Not Found … /responses/compact" was
  // labelled "exhausted" and the operator was advised to wait out a window that did not exist.
  // 401/403/429 deliberately fall through to the provider-rejected/auth/exhausted branches below.
  let m = t.match(/unexpected status (?:404|408|410|5\d\d)|internal server error|bad gateway|service unavailable|gateway time.?out|econnrefused|connection refused|socket hang ?up|network is unreachable/);
  if (m) return { reason: "backend-error", matched: m[0] };
  // #8778: ranked ABOVE the quota/auth patterns — the specimen text itself carries an "API key"
  // phrase, and either pattern reading first would relabel the same provider-side rejection.
  const pr = providerRejected(String(errText || ""));
  if (pr) return pr;
  const denied = modelAccessDenied(errText);
  if (denied) return denied;
  // #9919: a permission death with a non-zero exit is still the sandbox refusing the turn — named
  // on the TAIL evidence so a crash that merely quoted the phrase mid-stream stays crashed.
  const perm = permissionRejection(String(errText || ""));
  if (perm) return { reason: "permission-rejected", matched: perm };
  // "reached your … limit" / "usage limit" catch the subscription CLIs (Claude's "You've reached
  // your Fable 5 limit"), which say nothing about quota or credits and would otherwise read as a crash.
  // #9724: the OpenRouter billing phrasing — "requires more credits … can only afford 16" — and
  // "insufficient balance" name the same wall without any of the older tokens.
  const weekly = quotaWindow(errText);   // #15489: the park waits on the weekly reset
  if (weekly) return { reason: "exhausted", matched: weekly.matched, window: weekly.window };
  m = t.match(/apiproviderquotaexhaustederror|quota|payment required|requires more credits|can only afford|insufficient balance|402|429|too many requests|rate.?limit|usage limit|exceeded your|reached your [^.\n]*limit|insufficient (?:credits?|funds)|out of (?:credits?|quota)/);
  if (m) return { reason: "exhausted", matched: m[0] };
  m = t.match(/unauthor|401|invalid[ _-]?api[ _-]?key|forbidden|403|token expired|expired/);
  if (m) return { reason: "auth", matched: m[0] };
  // #7759: exit 0 with bytes on the stream but neither a changed worktree nor substantive output
  // is a HOLLOW turn — the CLI printed its banner and quit. It ranks BELOW every real failure
  // shape above: an auth-shaped or exhausted exit is that failure, never an empty turn.
  if (emptyTurn) return { reason: "empty-turn", matched: "exit 0 with no worktree change, no substantive output, no bus activity" };
  return { reason: "crashed", matched: `exit ${exit} with no known failure pattern`, stderrTail: failureStderrTail(errText) };
}

/** Read the prompt file if it exists (the turn prompt the CLI may echo into its transcript). */
export function readPromptText(pf) {
  try { return readFileSync(pf, "utf8"); } catch { return ""; }
}
