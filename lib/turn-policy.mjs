// Per-turn policy for a crew seat (#6134): is a bus message worth a turn, which card a session belongs
// to, what a turn cost, when an exhausted seat may wake. Lives outside the runner so it is unit-testable.
import { agyQuotaStatus } from "./agy-cli.mjs";
import { cardMovedSince } from "./burn-guard.mjs";
import { PARKING } from "./failure-rules.mjs";

/// The first card a message cites. A turn belongs to exactly one card, and this is how the runner
/// knows when a wake has moved to a different one.
export const CARD_REF_RE = /#(\d{1,7})(?!\d)/;
const CARD_REF_RE_G = /#(\d{1,7})(?!\d)/g;

/// #7061: a citation that HANDS THE CARD OVER, not one that merely mentions it: a work order opens with
/// what shipped, so the earliest id is routinely a DONE card. Shape (an assignment verb or label) decides.
const ASSIGN_CARD_RE = new RegExp([
  // a label: "YOUR CARD: #6983", "card #7010", "contract: #7061", "work order — #6897"
  String.raw`\b(?:your\s+card|card|contract|work\s+order|assignment)\s*(?:is\s*)?[:\u2014\u2013-]?\s*#(\d{1,7})(?!\d)`,
  // a verb that hands it over: "take #7061", "take card #6897", "work on #7001", "bounce on #6134"
  String.raw`\b(?:take|work|pick\s+up|resume|start|finish|bounced?)\s+(?:on\s+)?(?:card\s+)?#(\d{1,7})(?!\d)`,
  // the card as the subject of a hand-over: "#7061 is yours", "#7002 is bounced"
  String.raw`#(\d{1,7})(?!\d)\s+(?:is|are)\s+(?:yours|bounced|reopened|back)\b`,
].join("|"), "i");

export function cardRef(text) {
  const m = CARD_REF_RE.exec(String(text || ""));
  return m ? Number(m[1]) : 0;
}

/// Every card a message cites, in the order it cites them — what the runner uses to tell a wake
/// that names ONE card from one that names several.
export function cardRefs(text) {
  return [...String(text || "").matchAll(CARD_REF_RE_G)].map((m) => Number(m[1]));
}

/// #7763: the statuses "this card is work someone owes" — relay_board's mine view and the runner's
/// own-card resolution must agree on it, so the set lives in the one file both sides already import.
export const OPEN_CARD_STATUSES = ["doing", "testing", "todo"];

// A follow-up wake may arrive while the seat is already working the same card. In that case an
// implicit origin/main base would discard the useful meaning of its current branch tip.
export function sameCardWork(card, activeCard, commitMessages = "") {
  const id = Number(card) || 0;
  if (!(id > 0)) return false;
  if (Number(activeCard) === id) return true;
  return String(commitMessages).split(/\r?\n/).some(line => new RegExp(`(?:^|[^\\d])#${id}(?!\\d)`).test(line));
}

export function shouldAlignForContract(card, statedBase, activeCard, commitMessages = "") {
  return !!statedBase || !sameCardWork(card, activeCard, commitMessages);
}

/// #7763/#7765: a MESSAGE-CARD is a transcript of a bus message parked on the board ("NEW BUS
/// MESSAGE for you: …", the join note "You just joined …"), never work. A wake that cites only one
/// of these binds to no card at all — a seat sent chasing one spends the turn on card bookkeeping
/// and never reaches the question (#7765's kimi specimen, 1201s on a phantom id).
export const MESSAGE_CARD_PREFIXES = ["new bus message", "you just joined"];
export function isMessageCardTitle(title) {
  const t = String(title || "").trim().toLowerCase();
  return MESSAGE_CARD_PREFIXES.some((p) => t.startsWith(p));
}

/// #13923: may THIS seat instance work a card its name owns? A seat NAME is reused across
/// instances but the board's assignee only knows the name, so without a fence a fresh instance
/// inherits the name's old cards at kickoff (#12138). This instance's work: a card newer than its
/// start, or contracted after it. bootTs 0 fails OPEN; old assignments stay on the board, untouched.
export function ownCardForInstance(card, { bootTs = 0, contractedIds = null } = {}) {
  if (!(Number(bootTs) > 0)) return true;
  if ((Number(card?.ts) || 0) >= bootTs) return true;
  return !!contractedIds && contractedIds.has(Number(card?.id));
}

/// #13923: the card ids a direct post-start message contracted to this session — the ids its text
/// cites plus a hub-stamped `card` field. Direct only (a broadcast @mention contracts nothing),
/// from someone else, and meant to wake: `wake: false` is context by the sender's own word and
/// kind "status" is chatter — the same demotions the runner's shouldWake applies.
export function contractedCardIds(messages, { session = "", bootTs = 0 } = {}) {
  const ids = new Set();
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.to !== session || m.from === session) continue;
    if (m.wake === false || m.kind === "status") continue;
    if (Number(bootTs) > 0 && !(Number(m.ts) >= bootTs)) continue;
    const stamped = Number(m.card);
    if (Number.isFinite(stamped) && stamped > 0) ids.add(stamped);
    for (const id of cardRefs(m.text)) ids.add(id);
  }
  return ids;
}

/// The card this text ASSIGNS, or 0 when it only mentions cards. Leftmost assignment wins: an
/// order says what it wants first and explains itself after.
export function assignedCardRef(text) {
  const m = ASSIGN_CARD_RE.exec(String(text || ""));
  return m ? Number(m.slice(1).find((g) => g != null)) : 0;
}

/// The cards a message is a contract for: the `card` field, else every card cited by a message that opens as a
/// contract for one. Any other text only mentions cards, and a card's state then says nothing about the message.
export function contractCards(message) {
  if (Number(message?.card) > 0) return [Number(message.card)];
  const text = String(message?.text || "");
  return /^\s*contract\s*:?\s*(?:for\s+)?(?:card\s*)?#\d/i.test(text) ? [...new Set(cardRefs(text))] : [];
}

/// #10824: the CONTRACT MESSAGE BEING SERVED decides the card — the newest direct message's own
/// binding: a hub-stamped `card` field, else the id its own text ASSIGNS (#7061 shape), else its
/// first citation — never a contract queued behind it or the previous turn's card. Deference: a
/// newest message that re-cites an older assignment is commentary on it, and #7061's reading stands.
export function servedContractCard(messages, { session = "" } = {}) {
  const all = (Array.isArray(messages) ? messages : []).filter(Boolean);
  if (!all.length) return 0;
  const direct = session ? all.filter((m) => m.to === session) : [];
  if (!direct.length) return wakeCard(all, { session });
  const sorted = newestLast(direct);
  const served = sorted[sorted.length - 1];
  const stamped = Number(served?.card);
  if (Number.isFinite(stamped) && stamped > 0) return stamped;
  // #18281: an ask is never an order, whatever its words — "contract #12" inside a question
  // must not hand card 12 over. The ask still binds by its own citation below.
  const own = served?.kind === "ask" ? 0 : assignedCardRef(served?.text);
  if (own) return own;
  const named = cardRefs(served?.text);
  if (named.length) {
    const olderAssigned = new Set(sorted.slice(0, -1).filter((m) => m?.kind !== "ask")
      .map((m) => assignedCardRef(m?.text)).filter(Boolean));
    if (!named.some((c) => olderAssigned.has(c))) return named[0];
  }
  return wakeCard(all, { session });
}

/// #7061: the card a wake batch binds to. Direct messages outrank @mentions, the NEWEST assignment wins,
/// and only an assignment-free batch falls back to the newest message's first citation.
export function wakeCard(messages, { session = "" } = {}) {
  const all = (Array.isArray(messages) ? messages : []).filter(Boolean);
  if (!all.length) return 0;
  const direct = session ? all.filter((m) => m.to === session) : [];
  const pool = newestLast(direct.length ? direct : all);
  for (let i = pool.length - 1; i >= 0; i--) {
    const c = assignedCardRef(pool[i].text);
    if (c) return c;
  }
  for (let i = pool.length - 1; i >= 0; i--) {
    const c = cardRef(pool[i].text);
    if (c) return c;
  }
  // A batch whose only citation sits in an @mention still names a card; nothing is worse than 0.
  return all.map((m) => cardRef(m.text)).find(Boolean) || 0;
}

/// Chronological order, by whichever field EVERY message in the batch actually has. Mixing hub ids
/// with wall-clock ts across messages would sort by two different scales and silently misorder, so
/// a batch that is not uniform keeps the order the runner queued it in.
function newestLast(msgs) {
  for (const key of ["id", "ts"]) {
    if (msgs.every((m) => Number.isFinite(Number(m?.[key])))) {
      return msgs.map((m, i) => ({ m, i }))
        .sort((a, b) => (Number(a.m[key]) - Number(b.m[key])) || (a.i - b.i))
        .map((x) => x.m);
    }
  }
  return msgs;
}

/// Turn kinds that exist BEFORE or WITHOUT a wake message. Neither can carry a card, so neither
/// can ever be a state step. That is a fact about the SHAPE of the turn, not about configuration,
/// which is exactly why no amount of correct config makes it come out differently.
const NO_CARD_TURNS = {
  kickoff: "a kickoff runs before any message arrives, so it belongs to no card",
  pulse: "a pulse is a timer rather than a message, so it belongs to no card",
};

/// #7060: why THIS turn is not assembled from a WorkingState, or null when it is. The boot line proves
/// configuration only, so the runner asks this every turn; reasons are ordered by which constraint binds.
export function stateSkipReason({ mode = false, kind = "wake", breakerTripped = false, card = 0 } = {}) {
  if (!mode) return "state mode is off for this seat";
  const structural = NO_CARD_TURNS[String(kind)];
  if (structural) return structural;
  if (breakerTripped) return "the state-mode breaker tripped earlier this run, so the seat is back on the transcript path";
  if (!(Number(card) > 0)) return "this wake assigns no card, and a state turn is bound to exactly one";
  return null;
}

// ---- what a turn cost -------------------------------------------------------------------------
// Each CLI reports its own usage in its own words, and some report none at all. Ordered most
// specific first; the LAST match of the first pattern that hits wins, because a CLI that prints a
// running total prints the real one last. Zero means "this CLI said nothing", never "free".
const TOKEN_PATTERNS = [
  /tokens used[:\s]+([\d,]+)/gi,        // codex
  /\btotal tokens[:\s]+([\d,]+)/gi,     // opencode / glm / deepseek summaries
  /\btokens[:\s]+([\d,]+)/gi,           // "Tokens: 12,345"
  /([\d,]+)\s+tokens\b/gi,              // "12,345 tokens"
];

export function parseTurnTokens(text) {
  const s = String(text || "");
  for (const re of TOKEN_PATTERNS) {
    re.lastIndex = 0;
    let last = 0;
    for (const m of s.matchAll(re)) {
      const n = Number(String(m[1]).replace(/,/g, ""));
      if (Number.isFinite(n)) last = n;
    }
    if (last) return last;
  }
  return 0;
}

// ---- when an exhausted seat may be woken again ------------------------------------------------
// A CLI that hits its plan wall usually says when the wall lifts. Parsing it turns a blind retry
// ladder (60 redelivery turns on codex, 09-02) into one wait.
const MONTHS = "jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec";
const RESET_ABS_RE = new RegExp(
  String.raw`try again (?:at|on|after)\s+((?:${MONTHS})[a-z]*\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4},?\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:am|pm)?)`,
  "i",
);
const RESET_REL_RE = /try again in\s+(\d+)\s*(second|minute|hour|day)s?/i;
// A fixed rolling window ("5-hour usage limit") names no timestamp; the error time + N hours is the bound.
const RESET_WINDOW_RE = /\b(\d{1,3})[-\s]hours?\s+(?:usage\s+)?limit/i;

/// The epoch ms at which this seat may be retried, or 0 when the output named no time.
/// A "<N>-hour usage limit" window counts as N hours from `now`, the moment of the error.
export function parseResetAt(text, now = Date.now()) {
  const s = String(text || "");

  const iso = /\b(?:resets?(?: at)?|retry at)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i.exec(s);
  if (iso) { const at = Date.parse(iso[1]); if (Number.isFinite(at) && at > now) return at; }
  const abs = RESET_ABS_RE.exec(s);
  if (abs) {
    // "Sep 3rd, 2026 3:34 AM" — Date.parse rejects the ordinal suffix, so drop it.
    const t = Date.parse(abs[1].replace(/(\d{1,2})(st|nd|rd|th)/i, "$1"));
    if (Number.isFinite(t) && t > now) return t;
  }

  const rel = RESET_REL_RE.exec(s);
  if (rel) {
    const unit = { second: 1e3, minute: 60e3, hour: 3600e3, day: 86400e3 }[rel[2].toLowerCase()];
    if (unit) return now + Number(rel[1]) * unit;
  }

  const win = RESET_WINDOW_RE.exec(s);
  if (win && Number(win[1]) > 0) return now + Number(win[1]) * 3600e3;

  return 0;
}

/// #11860: a design, research or drill step legitimately ends with no commit and the card unmoved.
/// It still delivered when this seat wrote a note on its OWN card during the turn, or messaged
/// the contract's sender directly. Reading and saying nothing stays no-delivery.
export function turnDelivered({ newCommit, moved, session, t0, cardLogBefore = [], cardLog = [], events = [], assigners = [], seqBefore = 0 }) {
  if (newCommit || moved) return true;
  const ownNote = (cardLog || []).some(n => n && n.by === session && n.ts >= t0
    && !(cardLogBefore || []).some(old => old.ts === n.ts && old.by === n.by && old.text === n.text));
  if (ownNote) return true;
  return repliedToSender({ session, events, assigners, seqBefore });
}

/// The runner and its watchdog send under the seat's name too: with a `kind`, or as the "⏱ … STALLED" report. Neither is a reply.
function repliedToSender({ session, events = [], assigners = [], seqBefore = 0 }) {
  const owed = new Set((assigners || []).map(a => a && a.from).filter(f => f && f !== session));
  return (events || []).some(e => e && e.type === "message" && e.by === session
    && Number(e.id) > seqBefore && owed.has(e.toSession)
    && (!e.kind || e.kind === "ask") && !String(e.text || "").startsWith(`⏱ ${session} turn STALLED`));
}

/// #19201: what a turn that exited 0 without a word left behind, in words, or "" for nothing. A move counts
/// when this seat made it during the turn and the card is still there; `historyBefore` null means unread.
export function leftBehind({ newCommit, card, session, historyBefore = null, task = null, events = [], assigners = [], seqBefore = 0 }) {
  if (newCommit) return "a new commit";
  const move = historyBefore && (task?.history || []).findLast(h => h.by === session && h.to === task.status && h.from !== h.to
    && !historyBefore.some(old => old.ts === h.ts && old.by === h.by && old.to === h.to));
  if (move && ["testing", "blocked"].includes(move.to)) return `#${card} moved to ${move.to}`;
  return repliedToSender({ session, events, assigners, seqBefore }) ? "a reply to the sender" : "";
}

/// #11864/#15653: `lift` once the paused card is testing/done/failed or moved at all since the pause;
/// `bind` when the batch holds a newer contract for ANOTHER card (`drop` = stale messages for the
/// paused one); `none` when nothing cites the paused card; else `hold`.
export function budgetPause({ paused, status = "", messages = [], session = "", events = [] }) {
  if (!paused || !(paused.card > 0)) return { action: "none" };
  if (["testing", "done", "failed"].includes(status)) return { action: "lift" };
  if (cardMovedSince({ paused, status, events, session })) return { action: "lift" };
  const all = (Array.isArray(messages) ? messages : []).filter(Boolean);
  if (!all.some((m) => cardRefs(m.text).includes(paused.card) || Number(m.card) === paused.card)) return { action: "none" };
  const own = (m) => (Number(m.card) > 0 ? Number(m.card) : (assignedCardRef(m.text) || cardRefs(m.text)[0] || 0));
  const direct = newestLast(all.filter((m) => !session || m.to === session));
  const fresh = direct.at(-1);
  const next = fresh ? own(fresh) : 0;
  if (!(next > 0) || next === paused.card) return { action: "hold" };
  const drop = all.filter((m) => m !== fresh && contractCards(m).length > 0 && contractCards(m).every((card) => card === paused.card));
  return { action: "bind", card: next, drop };
}

/// The "queued" log line for an undelivered batch behind a park: a clock time when the retry is
/// bounded, a `trantor up` pointer when it is not.
export function queuedWording(retryAt, reason, agent, undelivered, now = Date.now(), restartCommand = `trantor up ${agent}`) {
  if (retryAt >= Number.MAX_SAFE_INTEGER / 2) return `parked (${reason || "exhausted"}) until \`${restartCommand}\` — ${undelivered} undelivered`;
  return `queued — ${undelivered} undelivered, next attempt at ${new Date(retryAt).toLocaleTimeString()} (in ${Math.max(0, Math.round((retryAt - now) / 1000))}s)`;
}

/// #6131: a qwen seat whose token plan is spent does not error — it stalls and returns nothing, so
/// the runner classified it `empty-output` and kept the ladder running against a wall. A silent
/// turn on a seat whose own balance row reads spent IS exhaustion, and parks like one.
export function quotaSpent(rows, now = Date.now()) {
  return (Array.isArray(rows) ? rows : []).some((r) => {
    if (!r || !r.ok) return false;
    if (r.provider === "agy") return agyQuotaStatus(r, now).state === "exhausted";
    if (r.kind === "quota") return r.remainingPct != null && r.remainingPct <= 0;
    if (r.kind === "windows") {
      return (r.windows || []).some((w) => w.locked || (w.usedPct != null && w.usedPct >= 100));
    }
    return r.remaining != null && r.remaining <= 0;
  });
}

/// Silent output and watchdog stalls need balance evidence; explicit failures keep their cause.
export function reasonWithBalances(reason, rows) {
  return ["empty-output", "stalled"].includes(reason) && quotaSpent(rows) ? "exhausted" : reason;
}

/// #6131: when the seat said nothing, its balance row is the only place the reset time exists —
/// `parseResetAt` had no output to read. The EARLIEST spent row wins, because the seat is usable
/// again the moment the first of its walls lifts. 0 when no spent row named a time.
/// agy is the exception: its selected group's 5h and weekly windows both constrain the seat.
export function quotaResetAt(rows, now = Date.now()) {
  const times = (Array.isArray(rows) ? rows : []).flatMap((r) => {
    if (!r || !r.ok) return [];
    if (r.provider === "agy") return [agyQuotaStatus(r, now).resetAt];
    if (r.kind === "quota") return r.remainingPct != null && r.remainingPct <= 0 ? [r.resetTime] : [];
    if (r.kind === "windows") {
      return (r.windows || []).filter((w) => w.locked || (w.usedPct != null && w.usedPct >= 100)).map((w) => w.resetsAt);
    }
    return [];
  }).map((t) => (Number.isFinite(t) ? t : Date.parse(t))).filter((t) => Number.isFinite(t) && t > now);
  return times.length ? Math.min(...times) : 0;
}

/// Seats that park rather than retry. A backend error is the provider having a bad minute and the
/// ladder is exactly right for it; a spent plan, a rejected key, or a provider-side key rejection
/// (#8778: the chatgpt-backend 401 on a seat whose login is valid) will not fix itself on a timer.
/// A refusal is about one request, so it never parks (#17918).
export const PARKING_REASONS = new Set(PARKING);

/// #6228: the sender's home project, by the same "name suffix after the last colon" convention
/// every crew/orch identity is minted with (isRunnerSession in crew-runner.mjs uses the mirror
/// check). A session id with no colon (a bare human alias) has no home project to fence.
export function senderProjectOf(session) {
  const s = String(session || "");
  return s.includes(":") ? s.slice(s.lastIndexOf(":") + 1) : "";
}

/// #6228: may a wake from `senderProject` reach a seat in `seatProject`? Same project always; a declared
/// `trantor policy link` opens two named projects; anything else is dropped, never worked.
export function isLinkedProject(senderProject, seatProject, links) {
  if (!senderProject || !seatProject || senderProject === seatProject) return true;
  return (Array.isArray(links) ? links : []).some((l) => {
    const ps = (l?.projects || []).map((p) => String(p || "").toLowerCase());
    return ps.includes(String(senderProject).toLowerCase()) && ps.includes(String(seatProject).toLowerCase());
  });
}

/// #7914: how many CUT turns a chain needs before the park notice owes evidence for them. The
/// threshold that PARKS is #6289's (a chain retries once, the second failed chain parks); this is
/// the point at which "PARKED (time-box)" stops being enough on its own and has to name which
/// turns the box killed and how.
export const CUT_CHAIN_PARK_MIN = 2;

/// #7914: what a park notice owes its reader — "PARKED (time-box)" alone sends them to three logs
/// to find out which turns died and how. notifyAssigners caps the line at 280 chars and the ask
/// sits at its tail, so the chain is named by its COUNT plus its most recent turn; the full chain
/// stays in the runner log and the ledger rows.
export const CUT_CHAIN_EVIDENCE_MAX = 1;
export function cutChainEvidence(rows) {
  const all = Array.isArray(rows) ? rows : [];
  const shown = all.slice(-CUT_CHAIN_EVIDENCE_MAX);
  const head = all.length > shown.length ? `${all.length} cut turns, last: ` : "";
  return head + shown.map((r) => {
    const exit = `exit ${r.exit ?? "?"}${r.signal ? ` (${r.signal})` : ""}`;
    // The box is named in the unit it was set in — a drill's seconds-long box must not round to
    // "the 0m box", which is the evidence line lying about the very number it exists to carry.
    const ms = Number(r.boxMs) || 0;
    const box = ms >= 60000 ? `${Math.round(ms / 60000)}m` : `${Math.round(ms / 1000)}s`;
    // Every row here is a BOX cut by construction — a stall never joins the chain — so the clause
    // names the box, and the extensions that bought the turn more of it.
    const how = `cut at the ${box} box${r.extensions ? ` after ${r.extensions} liveness extension(s)` : ""}`;
    return `turn ${r.turn} (${r.trigger || "?"}) ${exit} — ${how}`;
  }).join(" · ");
}

/// #7914: a park that a TIMER can clear. The box cutting a turn twice says nothing about the plan
/// or the key, so that park is a wait: it carries a window, resumes itself, and a direct message
/// ends it early. Exhaustion and a rejected key are walls — the ladder never succeeds against them
/// (#6134), so those parks hold until the reset or `trantor up`, whoever knocks.
export function isBoundedPark(reason) {
  return !PARKING_REASONS.has(reason);
}

// #11230: only an ask posted in this turn is delivery; an older unanswered ask cannot excuse it.
export function askDuringTurn(rows, startedAt) {
  const asks = rows.filter(row => Number(row.ts) >= startedAt
    && (row.kind === "ask" || /^❓\s/.test(String(row.text || ""))));
  return asks.sort((a, b) => Number(b.id) - Number(a.id))[0] || null;
}

export function askedVerdict(ask) {
  const firstLine = String(ask.text || "").trim().split(/\r?\n/)[0];
  return `asked: ${firstLine.replace(/^❓\s*(?:ask(?:s)?(?: on #[0-9]+)?\s*:\s*)?/, "")}`;
}

// Threaded assignments can follow an answer in the same message (#14520).
export function hasContractText(text) {
  return /\bcontract(?:\s*:|\s+(?:for\s+)?#\d+\b)/i.test(String(text || ""));
}

/// A result quotes what was asked. The hub lets only the lead send orders, so a quoted one must not read as one (#17919).
export function quoteOrder(text) {
  return String(text || "").replace(/\bcontract(?:\s*:\s*|\s+(?:for\s+)?(?=#\d+\b))/gi, "");
}

// #14520: reading a contract during another turn is not delivery of that contract.
// #18281: an ask is never a contract, whatever its words — a seat may ask "resend the full
// contract: it was cut" and no duty to deliver arises from the question.
export function owesReadContract(message, session, completedCards = []) {
  if (message.to !== session || message.wake === false) return false;
  if (message.kind === "ask") return false;
  if (message.kind !== "contract" && !hasContractText(message.text)) return false;
  const cards = cardRefs(message.text);
  if (Number(message.card) > 0) cards.push(Number(message.card));
  return !cards.length || cards.some(id => !completedCards.includes(id));
}

// #14847: per-seat turn clocks. TRANTOR_SEAT_TIMEOUTS is JSON keyed by persona or agent (persona
// wins), e.g. {"claude-4":{"turnMaxMs":3600000,"ceilingMs":7200000,"watchdogMs":1200000}}. A seat
// with no entry, or a value that does not parse, keeps the global clocks; a bad value is reported in
// `errors`, never thrown, because a typo must not stop a seat from booting.
export const SEAT_TIMEOUTS_ENV = "TRANTOR_SEAT_TIMEOUTS";
const SEAT_TIMEOUT_KEYS = ["turnMaxMs", "ceilingMs", "watchdogMs"];

export function seatTimeouts(raw, { persona = "", agent = "" } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) return { override: {}, from: "", errors: [] };
  let table;
  try { table = JSON.parse(text); } catch { return { override: {}, from: "", errors: [`${SEAT_TIMEOUTS_ENV} is not JSON`] }; }
  if (table === null || Object(table) !== table || Array.isArray(table)) return { override: {}, from: "", errors: [`${SEAT_TIMEOUTS_ENV} must be an object keyed by persona or agent`] };
  const from = persona && Object.hasOwn(table, persona) ? persona : (agent && Object.hasOwn(table, agent) ? agent : "");
  if (!from) return { override: {}, from: "", errors: [] };
  const entry = table[from] || {};
  const override = {}, errors = [];
  for (const key of SEAT_TIMEOUT_KEYS) {
    if (entry[key] === undefined) continue;
    const n = Number(entry[key]);
    // 0 is meaningful for turnMaxMs (no box) exactly as TRANTOR_TURN_MAX_MS=0 is; the watchdog
    // needs a real window, so it takes a positive value only.
    if (Number.isInteger(n) && (n > 0 || (n === 0 && key !== "watchdogMs"))) override[key] = n;
    else errors.push(`${from}.${key}=${JSON.stringify(entry[key])} ignored`);
  }
  return { override, from, errors };
}

// The three turn clocks for this seat: per-seat override, then the global env knobs, then the
// defaults, with exactly the pre-#14847 env semantics (`||`: an empty variable means the default).
export function turnClocks(override = {}, env = process.env) {
  const turnMaxMs = Math.max(0, Number(override.turnMaxMs ?? (env.TRANTOR_TURN_MAX_MS || 20 * 60 * 1000)));
  const ceilingMs = turnMaxMs ? Math.max(0, Number(override.ceilingMs ?? (env.TRANTOR_TURN_CEILING_MS || 60 * 60 * 1000))) : 0;
  const watchdogMs = override.watchdogMs || Number(env.TRANTOR_TURN_WATCHDOG_MS) || 10 * 60 * 1000;
  return { turnMaxMs, ceilingMs, watchdogMs };
}
