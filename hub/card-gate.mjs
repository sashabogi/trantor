// #17851: who may say how a card is checked. The seat that does the work never sets its own check.
import { readGate } from "../lib/seat-checks/decide.mjs";
import { mayDirect } from "./card-rights.mjs";

const refuse = (code, error) => ({ code, error });

/// Null when the request does not touch the check. Runs before any field changes, so a refused
/// request changes nothing.
export function gateChange(rules, auth, input, card = null) {
  if (input.gate === undefined) return null;
  const by = String(auth?.identity?.name || input.by || "").slice(0, 120);
  if (!mayDirect(rules, auth, card?.project || rules.canon(String(input.project || "").slice(0, 80)), by)) {
    return refuse(403, "only the orchestrator or the operator can set how a card is checked");
  }
  if (card?.dispatcherRevision !== undefined) {
    return refuse(409, "this card is run by the dispatcher, which has its own verification");
  }
  const { gate, error } = readGate(input.gate);
  return error ? refuse(400, error) : { gate, by };
}

/// The change goes on the card log, so a reviewer sees who chose the check and when.
export function applyGate(card, change, appendTaskLog) {
  if (!change || (card.gate || "") === change.gate) return;
  if (change.gate) card.gate = change.gate;
  else delete card.gate;
  appendTaskLog(card, change.by, change.gate ? `check set: ${change.gate}` : "check removed");
}
