// #17871: where the work on a card started, so a result speaks of this work and not of earlier cards on
// the same branch. The start stays until a result has been told; losing it only makes the list longer.
const KEPT = 200;

/// Before a turn: the first turn since the last told result marks the start.
export function markStart(starts, card, sha) {
  if (!sha) return;
  const start = starts[card] ||= { sha, turns: 0 };
  start.turns++;
  for (const old of Object.keys(starts).filter(c => c !== String(card)).slice(0, -KEPT)) delete starts[old];
}

/// After a result was told. A turn that began since then keeps its start.
export function closeStart(starts, card, turns) {
  if (starts[card]?.turns === turns) delete starts[card];
}

/// For the prompt of a turn whose card has a check: one result instead of a report and a result.
export const resultLine = card => `\n(The check on card #${card} runs by itself when this turn ends, and its result goes to whoever sent `
  + "the work. Write what you did in the card note, and do not send a separate message that you are finished. "
  + "Do send a message when you have a question, cannot finish, or found a problem the check does not show.)\n";
