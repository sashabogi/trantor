// Per-project approval policy for Capture tickets (#16685). ASK is the default: a ticket lands on
// the board but nothing may assign or move it until the owner approves. AUTO files a plain card.
import { asRecord } from "../lib/decode.mjs";

export const CAPTURE_MODES = ["ask", "auto"];

export function capturePolicy(state) {
  return { "*": "ask", ...asRecord(asRecord(state.orgPolicy)?.capture) };
}

export function captureApproval(state, project) {
  return capturePolicy(state)[project] === "auto" ? "auto" : "ask";
}

export function approvalRefusal(card) {
  return `card #${card.id} is a Capture ticket awaiting approval: trantor capture approve ${card.id}`;
}

/** Would this /task/update put a waiting ticket to work? Notes, titles and deletion stay open. */
export function startsWork(card, update) {
  if (card?.needsApproval !== true) return false;
  const assigns = update.assignee !== undefined && String(update.assignee) !== "";
  const moves = update.status !== undefined && update.status !== card.status;
  return assigns || moves;
}
