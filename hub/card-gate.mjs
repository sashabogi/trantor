// #17851: who may say how a card is checked. The seat that does the work never sets its own check.
import { readGate } from "../lib/seat-checks/decide.mjs";

const refuse = (code, error) => ({ code, error });

// A session can register itself under any kind, but only a crew runner reports an adapter version,
// so a seat that calls itself an orchestrator is still known on the card it works on.
function isSeat(state, auth, name, card) {
  if (auth?.identity?.kind === "human") return false;
  const peer = state.peers?.[name];
  const works = !!card && (card.assignee === name || card.workedBy === name);
  if (works && peer?.adapterVersion) return true;
  if (auth?.identity?.kind === "orch") return false;
  return peer?.kind !== "orch" && peer?.kind !== "human";
}

/// Null when the request does not touch the check. Runs before any field changes, so a refused
/// request changes nothing.
export function gateChange({ state, authMode }, auth, input, card = null) {
  if (input.gate === undefined) return null;
  const name = String(auth?.identity?.name || input.by || "").slice(0, 120);
  if ((authMode !== "off" && !auth?.identity) || isSeat(state, auth, name, card)) {
    return refuse(403, "only the orchestrator or the operator can set how a card is checked");
  }
  if (card?.dispatcherRevision !== undefined) {
    return refuse(409, "this card is run by the dispatcher, which has its own verification");
  }
  const { gate, error } = readGate(input.gate);
  return error ? refuse(400, error) : { gate, by: name };
}

/// The change goes on the card log, so a reviewer sees who chose the check and when.
export function applyGate(card, change, appendTaskLog) {
  if (!change || (card.gate || "") === change.gate) return;
  if (change.gate) card.gate = change.gate;
  else delete card.gate;
  appendTaskLog(card, change.by, change.gate ? `check set: ${change.gate}` : "check removed");
}
