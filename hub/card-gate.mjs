// #17851: who may say how a card is checked. The seat that does the work never sets its own check.
import { readGate } from "../lib/seat-checks/decide.mjs";

const SEATS_KEPT = 1000;
const refuse = (code, error) => ({ code, error });

/// A crew runner registers with the seat's key before the seat's model gets its first turn. That
/// marks the key as a seat for good: unregistering or registering under another kind changes the
/// peer row, never this list. It sits in the project's record because that survives a restart.
export function markSeat({ state, markDirty }, auth, project) {
  const key = auth?.identity && auth.pubkey;
  if (!key || !project || isSeatKey(state, key)) return;
  const meta = state.projectMeta[project] ?? {};
  state.projectMeta[project] = { ...meta, seatKeys: [...(meta.seatKeys || []), key].slice(-SEATS_KEPT) };
  markDirty();
}

const isSeatKey = (state, key) => Object.values(state.projectMeta || {}).some(meta => meta?.seatKeys?.includes(key));

/// The signed names that ever moved the card to doing or testing.
export function noteWorker(card, status, auth) {
  const name = auth?.identity?.name;
  if (name && ["doing", "testing"].includes(status) && !card.workers?.includes(name)) {
    card.workers = [...(card.workers || []), name].slice(-20);
  }
}

// Never the peer row, which a session writes about itself. The hub has no lasting orchestrator role
// for an agent key, so the rule is: the operator may; a key that ever ran a seat may not; any other
// session may, unless it works on the card and did not file it.
function mayChoose({ state, authMode, scopeAllows }, auth, card, project, by) {
  const { identity } = auth || {};
  // A hub without signatures cannot tell who asks. There only the honest mistake is caught.
  if (authMode === "off") return !by || !state.peers?.[by]?.adapterVersion;
  if (!identity || auth.warning) return false;
  if (identity.kind === "human" || scopeAllows(identity, project, "owner")) return true;
  if (isSeatKey(state, auth.pubkey)) return false;
  const works = [card?.assignee, card?.workedBy, ...(card?.workers || [])].includes(identity.name);
  return !works || card.filedBy === auth.pubkey;
}

/// Null when the request does not touch the check. Runs before any field changes, so a refused
/// request changes nothing.
export function gateChange(rules, auth, input, card = null) {
  if (input.gate === undefined) return null;
  const by = String(auth?.identity?.name || input.by || "").slice(0, 120);
  if (!mayChoose(rules, auth, card, card?.project || String(input.project || ""), by)) {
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
