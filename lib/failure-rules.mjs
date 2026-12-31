// How a turn failed, as one table. A row names the reason and how to recognize it; VERDICTS says who
// the failure is about and what may happen next. The first row that matches wins.
import { redactKeys } from "./redact.mjs";

/// scope: "request" (this text), "seat" (this process or machine), "account" (the login or plan).
/// next:  "later" (try again), "at-time" (when a window ends), "when-acted" (somebody has to fix it), "never".
export const VERDICTS = {
  "empty-output": { scope: "request", next: "later" },
  "empty-turn": { scope: "request", next: "later" },
  "cut-signal": { scope: "request", next: "later" },
  crashed: { scope: "request", next: "later" },
  refused: { scope: "request", next: "never" },
  "permission-rejected": { scope: "request", next: "when-acted" },
  killed: { scope: "seat", next: "later" },
  "missing-cli": { scope: "seat", next: "later" },
  "out-of-memory": { scope: "seat", next: "when-acted" },
  "memory-isolation": { scope: "seat", next: "when-acted" },
  "backend-error": { scope: "account", next: "later" },
  exhausted: { scope: "account", next: "at-time" },
  "rate-limited": { scope: "account", next: "later" },
  auth: { scope: "account", next: "when-acted" },
  "provider-rejected": { scope: "account", next: "when-acted" },
  "model-access": { scope: "account", next: "when-acted" },
};

/// A park holds every message, so only a failure of the seat or its account may cause one that no timer ends.
export const PARKING = Object.keys(VERDICTS).filter(reason =>
  VERDICTS[reason].scope !== "request" && ["at-time", "when-acted"].includes(VERDICTS[reason].next));

/** A real answer is long; a turn that was only an error is a couple of lines (#5405). */
export const OWN_OUTPUT_ANSWER_MIN = 400;

// ---- what the CLI said, as opposed to what the seat read ---------------------------------------
// A CLI prints its own failure at the end. Lines from a diff, a search or a numbered listing are
// text the seat had on screen, and a number alone is a count or a line number until a line calls it a status.
const CLOSING = 1500;
const READ_LINE = /^\s*(?:>|\+{1,3}\s*\S|-{1,3}\s*[^\d\s-]|[\w./-]+\.\w+:\d+|\d+\s*[|│→]|\d+\t)/;
const ERROR_HEAD = /^\W*(?:(?:api|stream|request|provider|fatal) )?[\w.]*(?:error|fatal|failed)\b[^:]{0,20}:/i;
const STATUS_WORDS = { 401: "unauthori[sz]ed", 402: "payment required", 403: "forbidden", 429: "too many requests" };

const spoken = text => String(text || "").slice(-CLOSING).split("\n")
  .map(line => line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")).filter(line => !READ_LINE.test(line));

const statusRe = code => new RegExp(String.raw`(?:\b(?:http(?:/\d(?:\.\d)?)?|status|code)|error)\b["'\s:=([]{0,4}(?:(?:status|code)["'\s:=]{0,4})?${code}\b|\b${code}\W{1,3}${STATUS_WORDS[code]}`, "i");
const STATUS = Object.fromEntries(Object.keys(STATUS_WORDS).map(code => [code, statusRe(code)]));

/** The first line that carries the pattern; alone, the pattern has to open the line or follow "Error:". */
function lineWith(turn, pattern, alone = false) {
  return turn.lines.find(line => {
    const hit = pattern.exec(line);
    return hit && (!alone || ERROR_HEAD.test(line) || !/\w/.test(line.slice(0, hit.index)));
  }) || "";
}
const phrase = (turn, pattern, alone) => (pattern.exec(lineWith(turn, pattern, alone)) || [""])[0];
const providerSaid = line => redactKeys(line).replace(/^\W*(?:\w+ )?error:\s*/i, "").trim().slice(0, 200);

// ---- the patterns ------------------------------------------------------------------------------
const REFUSAL = /\b(?:content|request|prompt|message|input|response|output) (?:was|has been|is|were) (?:flagged|filtered)\b|flagged as potentially|(?:refused|rejected|blocked|declined) by (?:\w+['’]?s? ){0,3}(?:safety|content|moderation)|violat\w* (?:[\w'’]+ ){0,3}(?:usage|content|safety) polic|content[ _-]?(?:filter|policy)[ _-]?(?:violation|error|triggered)|content management policy/i;
const FORBIDDEN = new RegExp(String.raw`${STATUS[403].source}|^\W*(?:[\w.]+ )?[\w.]*error:\s*forbidden\b`, "i");
const BACKEND = /unexpected status (?:404|408|410|5\d\d)|internal server error|bad gateway|service unavailable|gateway time.?out|econnrefused|connection refused|socket hang ?up|network is unreachable/i;
const CREDENTIALS = /unauthori[sz]ed|unauthenticated|(?:invalid|incorrect|missing|expired|revoked)[ _-]?(?:x-)?(?:api[ _-]?key|(?:access|auth)[ _-]?token|credentials?)|auth(?:entication)?[ _-]?(?:failed|failure|required|error)|(?:token|credentials?|login|api[ _-]?key)(?: has| is| was)? (?:expired|revoked)|not (?:logged|signed) in|(?:log|sign) in (?:again|to continue)|login required/i;
// "Too many requests" alone is about the pace. Only words about the plan say that the plan is used up (#19040).
const PACE = /too many requests|rate.?limit/i;
const QUOTA = /apiproviderquotaexhaustederror|quota|payment required|requires more credits|can only afford|insufficient balance|usage.?limit|(?:hour|daily|weekly|monthly|session) limit|exceeded your (?!rate)|reached your (?!rate)[^.\n]*limit|insufficient (?:credits?|funds)|out of (?:credits?|quota)/i;
// A clean exit needs plainer words: a short honest answer may well mention a rate limit (#9724).
export const BILLING_RE = /requires more credits|can only afford|http 402|insufficient balance|payment required/i;
const WEEKLY = /reached your (?:weekly|7-day)(?: \(7-day\))? usage limit|(?:weekly|7-day) (?:usage )?(?:limit|quota) (?:reached|exceeded|exhausted)/i;
const MODEL_ACCESS = /access to (?:the )?model (?:is )?denied|not eligible (?:to|for) (?:use|using) (?:this|the) model|eligible for using the model|do(?:es)? not have access to (?:the )?model/i;

/** The spent quota window a failure names: { window: "weekly", matched } or null (#15489). */
export function quotaWindow(text) {
  const m = WEEKLY.exec(String(text || ""));
  return m ? { window: "weekly", matched: m[0] } : null;
}

/** The provider's own sentence about the spent window, for a park notice, or "". */
export function quotaEvidence(errText) {
  const text = String(errText || ""), m = WEEKLY.exec(text);
  if (!m) return "";
  const line = text.slice(text.lastIndexOf("\n", m.index) + 1).split("\n")[0];
  const from = line.search(/you(?:'|’)ve reached|reached your/i);
  const said = line.slice(Math.max(0, from)).split(/\s+(?=to continue|purchase extra|upgrade your)/i)[0];
  return `weekly window spent: ${redactKeys(said).trim().slice(0, 200)}`;
}

/** #8778: a 401 from the ChatGPT backend is OpenAI turning down its own key. The login is fine. */
export function providerRejected(errText) {
  const text = String(errText || "");
  if (!/\b401\b/.test(text) || !/chatgpt\.com\/backend-api/i.test(text)) return null;
  const id = (/request id:\s*([a-z0-9][a-z0-9-]*)/i.exec(text) || [])[1] || "";
  return { reason: "provider-rejected",
    matched: `401 from https://chatgpt.com/backend-api${id ? ` (request id ${id})` : ""} — OpenAI rejected its own subscription key server-side; wait or check the OpenAI account, logging in again will not help` };
}

/** #14850: the account cannot use the pinned model; the provider's own line is the reason. */
export function modelAccessDenied(errText) {
  const line = String(errText || "").split("\n")
    .map(l => l.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/^\s*error:\s*/i, "").trim())
    .find(l => MODEL_ACCESS.test(l));
  return line ? { reason: "model-access", matched: line.slice(0, 200) } : null;
}

// #9919: a sandbox rejection is the last thing a dying turn prints, however long the turn was, so
// only the tail is judged and an earlier commit does not excuse it (#13945).
export const PERMISSION_RE = /rejected permission to use this specific tool call|permission requested: .*?auto-rejecting/i;
export const PERMISSION_TAIL = 600;
const PERMISSION_PATH = /permission requested:\s*\S+\s*\(([^)]*)\);?\s*auto-rejecting/i;

export function permissionRejection(ownText) {
  const tail = String(ownText || "").slice(-PERMISSION_TAIL), m = PERMISSION_RE.exec(tail);
  if (!m) return null;
  const path = (PERMISSION_PATH.exec(tail) || [])[1] || "";
  return path ? `the sandbox auto-rejected permission for ${path}` : m[0];
}

export function permissionTool(ownText) {
  if (!permissionRejection(ownText)) return null;
  return (String(ownText).slice(-PERMISSION_TAIL).match(/permission requested:\s*(\S+)/i) || [])[1] || "this specific tool call";
}

// ---- the table ---------------------------------------------------------------------------------
// find:  what a failed turn has to show. It answers with the evidence, or nothing.
// clean: the same for a turn that exited 0, where the error has to be all the CLI said.
const exitIs = (code, said) => turn => turn.exit === code && said;
const RULES = [
  { reason: "empty-output", find: turn => turn.emptyOutput && "exit 0 with no output on either stream" },
  { reason: "missing-cli", find: exitIs(127, "exit 127 — command not found") },
  // A signal says why the process ended, so nothing it had printed by then may outrank it (#7099, #7752, #11360).
  { reason: "cut-signal", find: exitIs(141, "exit 141 — SIGPIPE from the time box sweep, not a provider failure") },
  { reason: "cut-signal", find: turn => turn.cut && turn.exit === 137 && "exit 137 — SIGKILL from the time box sweep, not a provider failure" },
  { reason: "killed", find: exitIs(143, "exit 143 — SIGTERM, a deliberate kill of the CLI process, not a provider failure") },
  { reason: "refused", find: turn => providerSaid(lineWith(turn, REFUSAL)), clean: turn => providerSaid(lineWith(turn, REFUSAL, true)) },
  { reason: "backend-error", find: turn => phrase(turn, BACKEND).toLowerCase() },
  { reason: "provider-rejected", find: turn => providerRejected(turn.said)?.matched, clean: turn => providerRejected(turn.said)?.matched },
  { reason: "model-access", find: turn => modelAccessDenied(turn.said)?.matched },
  { reason: "permission-rejected", find: turn => permissionRejection(turn.text), clean: turn => permissionRejection(turn.text), always: true },
  { reason: "exhausted", find: turn => quotaWindow(turn.said) },
  { reason: "exhausted", find: turn => (lineWith(turn, STATUS[402]) && "402") || phrase(turn, QUOTA).toLowerCase(),
    clean: turn => phrase(turn, BILLING_RE) },
  { reason: "rate-limited", find: turn => (lineWith(turn, STATUS[429]) && "429") || phrase(turn, PACE).toLowerCase() },
  { reason: "auth", find: turn => (lineWith(turn, STATUS[401]) && "401") || phrase(turn, CREDENTIALS),
    clean: turn => (lineWith(turn, STATUS[401], true) && "401") || phrase(turn, CREDENTIALS, true) },
  // #17918: 403 means the provider said no to this request. It says nothing about the login.
  { reason: "refused", find: turn => bare(lineWith(turn, FORBIDDEN)), clean: turn => bare(lineWith(turn, FORBIDDEN, true)) },
  { reason: "empty-turn", find: turn => turn.emptyTurn && "exit 0 with no worktree change, no substantive output, no bus activity" },
];
const bare = line => line && { matched: providerSaid(line), bare: true };

const facts = (text, rest) => { const lines = spoken(text); return { ...rest, text: String(text || ""), lines, said: lines.join("\n") }; };
const verdict = (reason, found) => ({ reason, ...VERDICTS[reason], ...(found.matched ? found : { matched: found }) });

export function matchFailure(turn) {
  const known = facts(turn.text, turn);
  for (const rule of RULES) {
    const found = rule.find(known);
    if (found) return verdict(rule.reason, found);
  }
  return null;
}

/** A turn that exited 0 although its output is the failure itself, or null. A commit is real work. */
export function cleanExitFailure(text, realWork = false) {
  const turn = facts(text, {});
  const onlyThis = !realWork && turn.text.length < OWN_OUTPUT_ANSWER_MIN;
  for (const rule of RULES) {
    const found = rule.clean && (onlyThis || rule.always) && rule.clean(turn);
    if (found) return verdict(rule.reason, found);
  }
  return null;
}
