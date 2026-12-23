// #17663: which Mac opens a project for its waiting Capture tickets.
import { isOrchestrator } from "./project-lead.mjs";

// The desktop's own fallback label: its machine id lowercased, other characters as dashes. A peer
// can carry the mixed-case id, and only the normalized form can claim a start.
export function machineName(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "-").slice(0, 24).replace(/^-+|-+$/g, "");
}

// Without a configured machineLabel the hooks send no machine, but an orchestrator is always named
// <machine id>:<project>.
function peerMachine(session, peer) {
  return machineName(peer.machine || (peer.kind === "orch" ? session.split(":")[0] : ""));
}

export function machinesSeen(ctx) {
  const machines = new Map();
  const see = (name, seen, projects) => {
    if (!name) return;
    const row = machines.get(name) ?? { seen: 0, projects: null };
    machines.set(name, { seen: Math.max(row.seen, seen || 0), projects: projects ?? row.projects });
  };
  for (const [session, peer] of Object.entries(ctx.state.peers)) see(peerMachine(session, peer), peer.lastSeen);
  for (const report of ctx.machineReports()) see(machineName(report.machine), report.seen, report.projects);
  return machines;
}

function standIns(ctx) {
  const sessions = new Set();
  for (const hosts of ctx.leases?.policies.values() ?? []) for (const host of hosts.slice(1)) sessions.add(host.session);
  return sessions;
}

export function startMachine(ctx, project, machines) {
  const { state } = ctx;
  const excluded = standIns(ctx);
  const orchestrators = Object.entries(state.peers)
    .filter(([session, peer]) => !excluded.has(session) && isOrchestrator(ctx, peer.project, session) && peerMachine(session, peer))
    .sort(([, a], [, b]) => (b.lastSeen || 0) - (a.lastSeen || 0));
  const meta = state.projectMeta[project];
  const own = orchestrators.find(([, peer]) => peer.project === project);
  if (own) {
    // Remembered because an exited or pruned session leaves no peer row behind.
    const name = peerMachine(...own);
    if (meta.orchMachine !== name) { meta.orchMachine = name; ctx.markDirty(); }
  }
  const home = meta.orchMachine || machineName(ctx.leases?.policies.get(project)?.[0]?.machine);
  if (home) return home;
  // Any Mac hosting an orchestrator now, unless its published project list says it lacks this one.
  const online = orchestrators.filter(([, peer]) => ctx.now() - peer.lastSeen < ctx.ONLINE_MS)
    .map(([session, peer]) => peerMachine(session, peer));
  return online.find(name => machines.get(name)?.projects?.includes(project))
    ?? online.find(name => !machines.get(name)?.projects) ?? "";
}
