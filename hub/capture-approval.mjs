// Per-project approval policy for Capture tickets (#16685). ASK is the default: a ticket lands on
// the board but nothing may assign or move it until the owner approves. AUTO files a plain card.
import { asRecord } from "../lib/decode.mjs";

export const CAPTURE_MODES = ["ask", "auto", "roster"];

export function capturePolicy(state) {
  return { "*": "ask", ...asRecord(asRecord(state.orgPolicy)?.capture) };
}

export function captureApproval(state, project) {
  return capturePolicy(state)[project] ?? "ask";
}

export function captureNeedsApproval(state, project, recordedBy) {
  const mode = captureApproval(state, project);
  if (mode === "auto") return false;
  if (mode !== "roster") return true;
  const name = recordedBy?.name?.trim().toLowerCase();
  if (!name) return true;
  const matches = (state.capturePeople || []).filter(person => person.name.trim().toLowerCase() === name);
  return matches.length !== 1 || (matches[0].projects.length > 0 &&
    !matches[0].projects.some(p => p.toLowerCase() === project.toLowerCase()));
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
