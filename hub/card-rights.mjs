// #17851: which keys hand work out and which do it. Decides who may choose a card's check (card-gate.mjs)
// and who may ask the operator to try something (card-try.mjs).
const KEYS_KEPT = 1000;

const kept = (state, list, key) => Object.values(state.projectMeta || {}).some(meta => meta?.[list]?.includes(key));

export const ranSeat = (state, key) => kept(state, "seatKeys", key);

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
  if (!list || (list === "seatKeys" ? ranSeat(state, key) : state.projectMeta[project]?.orchKeys?.includes(key))) return;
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

// The operator may, and an orchestrator of the card's project that never ran a seat. Where a lease exists
// that is its lead, whatever kind it registered as, and no other key. Nobody else.
export function mayDirect({ state, authMode, scopeAllows, leases }, auth, project, by) {
  const { identity } = auth || {};
  // A hub without signatures cannot tell who asks. There only the honest mistake is caught.
  if (authMode === "off") return !by || !state.peers?.[by]?.adapterVersion;
  if (!identity || auth.warning) return false;
  if (identity.kind === "human" || scopeAllows(identity, project, "owner")) return true;
  if (ranSeat(state, auth.pubkey)) return false;
  const lead = leases?.lead(project);
  if (lead) return lead.session === identity.name && lead.pubkey === auth.pubkey;
  return !!state.projectMeta?.[project]?.orchKeys?.includes(auth.pubkey);
}
