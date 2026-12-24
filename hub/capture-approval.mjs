// Per-project approval policy for Capture tickets (#16685). AUTO is the default (#17662): the ticket
// is a plain card and goes straight to the orchestrator. ASK holds it until the owner approves.
import { asRecord } from "../lib/decode.mjs";

export const CAPTURE_MODES = ["ask", "auto", "roster"];

export function capturePolicy(state) {
  return { ...asRecord(asRecord(state.orgPolicy)?.capture), "*": "auto" };
}

// A stand-in orchestrator only works approved tickets, so a project that has one always asks.
export function captureApproval(state, project, leases) {
  return capturePolicy(state)[project] ?? (leases?.policies.has(project) ? "ask" : "auto");
}

/// recordedBy: who a person's key or the Capture service says recorded it. Without one the roster lets nothing through.
export function captureNeedsApproval(state, project, recordedBy, leases) {
  const mode = captureApproval(state, project, leases);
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
