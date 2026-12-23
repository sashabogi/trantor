// #17851: who may say how a card is checked. The seat that does the work never sets its own check.
import { readGate } from "../lib/seat-checks/decide.mjs";

const KEYS_KEPT = 1000;
const refuse = (code, error) => ({ code, error });

const kept = (state, list, key) => Object.values(state.projectMeta || {}).some(meta => meta?.[list]?.includes(key));

/// What a key was when it first registered stays in the project's record, which survives a restart.
/// Unregistering or coming back under another kind changes the peer row, never these lists.
/// A runner registers with the seat's key before the seat's model gets its first turn, and seat always
/// wins over orchestrator. What stays open: a key that registers as orchestrator and never ran a seat.
export function markKey({ state, markDirty, canon }, auth, input) {
  const key = auth?.identity && !auth.warning && auth.pubkey;
  if (!key || auth.identity.name !== input.session) return;
  const project = canon(String(input.project || "").slice(0, 80));
  if (!project || Object.hasOwn(Object.prototype, project)) return;
  const list = roleList(input);
  if (!list || (list === "seatKeys" ? kept(state, list, key) : state.projectMeta[project]?.orchKeys?.includes(key))) return;
  const meta = state.projectMeta[project] ?? {};
  state.projectMeta[project] = { ...meta, [list]: [...(meta[list] || []), key].slice(-KEYS_KEPT) };
  markDirty();
}

// The runner says which of the two it was started as. An older one does not, and only the name tells
// that bin/orchestrate.mjs started it; it must not be taken for a seat for good.
function roleList({ persona, agent, adapterVersion, role, kind, session }) {
  if (persona && agent && adapterVersion) {
    if (role === "orchestrator") return "orchKeys";
    return role === "seat" || !String(session).includes("-orch:") ? "seatKeys" : "";
  }
  return kind === "orch" ? "orchKeys" : "";
}

// The operator may, and an orchestrator of the card's project that never ran a seat. Nobody else.
function mayChoose({ state, authMode, scopeAllows }, auth, project, by) {
  const { identity } = auth || {};
  // A hub without signatures cannot tell who asks. There only the honest mistake is caught.
  if (authMode === "off") return !by || !state.peers?.[by]?.adapterVersion;
  if (!identity || auth.warning) return false;
  if (identity.kind === "human" || scopeAllows(identity, project, "owner")) return true;
  return !kept(state, "seatKeys", auth.pubkey) && !!state.projectMeta?.[project]?.orchKeys?.includes(auth.pubkey);
}

/// Null when the request does not touch the check. Runs before any field changes, so a refused
/// request changes nothing.
export function gateChange(rules, auth, input, card = null) {
  if (input.gate === undefined) return null;
  const by = String(auth?.identity?.name || input.by || "").slice(0, 120);
  if (!mayChoose(rules, auth, card?.project || rules.canon(String(input.project || "").slice(0, 80)), by)) {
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
