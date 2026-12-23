// The hub's one answer to "who leads this project".
import { isAddressablePeer } from "../lib/orchestrator-target.mjs";
import { ranSeat } from "./card-rights.mjs";
import { presenceOf } from "./orchestrator.mjs";

/// Whether this session is an orchestrator of the project. Where a lease exists only the hosts the owner
/// named count, by key. Elsewhere it is one that says so, or one the runner started as such, which keeps
/// the kind "agent". A key that ever ran a seat is never one.
export function isOrchestrator({ state, leases }, project, session) {
  const peer = state.peers?.[session];
  if (!project || peer?.project !== project) return false;
  const hosts = leases?.policies.get(project);
  if (hosts?.length) return hosts.some(host => host.session === session && host.pubkey === peer.pubkey);
  const known = peer.kind === "orch" || !!state.projectMeta?.[project]?.orchKeys?.includes(peer.pubkey);
  return known && !ranSeat(state, peer.pubkey);
}

function leaseLead({ state }, lead, times) {
  const { session, machine, pubkey, held, renewedAt } = lead;
  const row = state.peers?.[session];
  const presence = presenceOf(session, row?.pubkey === pubkey ? row : null, times);
  if (!held) return { ...presence, machine: presence.machine || machine };
  return { session, machine, lastSeen: renewedAt, state: presence.state === "running" ? "running" : "idle" };
}

/// { session, state: running | idle | absent, machine, lastSeen }, with an empty session when nobody leads.
/// With a lease: its holder, or the primary host while nobody holds it. Without one: online before offline,
/// a session that says it is the orchestrator before one the runner started, then the one seen last.
export function projectOrchestrator(ctx, project, { except = "" } = {}) {
  const times = { now: ctx.now(), onlineMs: ctx.ONLINE_MS };
  const lead = ctx.leases?.lead(project);
  if (lead) return lead.session === except ? presenceOf("", null, times) : leaseLead(ctx, lead, times);
  const peers = ctx.state.peers || {};
  const rank = session => [Number(presenceOf(session, peers[session], times).state !== "absent"),
    Number(peers[session].kind === "orch"), Number(peers[session].lastSeen) || 0];
  const [best] = Object.keys(peers)
    .filter(session => isAddressablePeer(session, except) && isOrchestrator(ctx, project, session))
    .map(session => ({ session, rank: rank(session) }))
    .sort((a, b) => b.rank[0] - a.rank[0] || b.rank[1] - a.rank[1] || b.rank[2] - a.rank[2]);
  return presenceOf(best?.session || "", best && peers[best.session], times);
}

/// For a peer list: true on the lead, false on a session that calls itself orchestrator but is not one to
/// the hub, undefined on everyone else.
export function leadMarks(ctx) {
  const leads = new Map();
  return (session, peer) => {
    const { project } = peer;
    if (!leads.has(project)) leads.set(project, projectOrchestrator(ctx, project).session);
    if (!isOrchestrator(ctx, project, session)) return peer.kind === "orch" ? false : undefined;
    return leads.get(project) === session || undefined;
  };
}
