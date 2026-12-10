// #13474: tokens spent on one contract since the seat's last commit, judged against a ceiling.
// Pure: the runner owns the counters and the sends, this decides whether the seat has burned out.
export const DEFAULT_BURN_CEILING = 1_000_000;

export function burnCeiling(env = process.env) {
  return Math.max(0, Number(env.TRANTOR_CARD_TOKEN_BUDGET || DEFAULT_BURN_CEILING));
}

/** The counters after a turn: a commit is progress and zeroes the count, anything else adds. */
export function afterTurn({ tokens, commits }, { spent, committed }) {
  return committed ? { tokens: 0, commits: commits + 1 } : { tokens: tokens + (spent > 0 ? spent : 0), commits };
}

/** #15653: the ONE command that releases a budget-held seat. It is a card move, and it lifts the
 *  pause on the seat that is already running. `trantor up <agent>` never could: it allocates a new
 *  persona next to the paused one (glm-10 stayed paused while glm-11 started). */
export function budgetRelease(card) {
  return `relay_task_move ${card} doing`;
}

/** null while under the ceiling; else the one message and the one card note for this episode. */
export function burnVerdict({ card, tokens, commits, ceiling, stopped }) {
  if (stopped || ceiling <= 0 || !(card > 0) || tokens < ceiling) return null;
  const made = `${commits} commit(s) made on this contract`;
  const text = `⛔ #${card} hit its token budget: ${tokens} ≥ ${ceiling} tokens since the last commit, ${made}.`
    + ` Further turns for THIS card are paused until the card moves. Release: \`${budgetRelease(card)}\` (any status, even the one it has; a contract for another card also runs).`;
  return { text, note: `parked at the burn ceiling: ${tokens} tokens spent since the last commit (ceiling ${ceiling}), ${made}.` };
}

/** #15653: the bus line a held contract earns, and the seat status that says so on /contracts. */
export function budgetHeldNotice({ session, card, tokens, ceiling }) {
  return `⏸ ${session} is HELD, not working: #${card} is over its token budget (${tokens} ≥ ${ceiling}), so your contract is queued and no turn runs.`
    + ` Release: \`${budgetRelease(card)}\` (any move of the card releases this same seat).`;
}
export function budgetHeldStatus(card) {
  return `held · #${card} over its token budget · release: ${budgetRelease(card)}`;
}

/** #15653: one notice per held batch. Redelivering the same queue is the same state; a new message
 *  for the paused card is a new state and earns one more line. */
export function heldNoticeKey(card, messages) {
  const ids = (Array.isArray(messages) ? messages : []).map((m) => Number(m?.id) || 0);
  return `${card}:${ids.length ? Math.max(...ids) : 0}`;
}

/** #15653: has the paused card moved since the pause? A status other than the one it had, or any
 *  move event after the pause's high-water event id by someone other than this seat. A re-move to
 *  the status it already has is an `updated` event carrying `status`; notes and summaries carry none. */
export function cardMovedSince({ paused, status = "", events = [], session = "" }) {
  if (!paused) return false;
  if (paused.status && status && status !== paused.status && status !== "deleted") return true;
  const mark = paused.eventId === undefined || paused.eventId === null ? NaN : Number(paused.eventId);
  if (!(mark >= 0)) return false;
  return (Array.isArray(events) ? events : []).some((e) => e && Number(e.id) > mark
    && (e.type === "moved" || (e.type === "updated" && e.status)) && String(e.by || "") !== session);
}
