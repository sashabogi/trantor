// #17631: a handoff ends one session and must bring back another. When nothing has reported in for
// the project by the deadline, tell the owner once. The hub watches because the Mac app that runs
// the handoff can be the part that failed.
import { isOrchestrator } from "./project-lead.mjs";

export function watchHandoffs({ state, now, ONLINE_MS, appendEvent }) {
  const time = now();
  let changed = false;
  for (const [index, handoff] of state.handoffLog.entries()) {
    if (handoff.checked || time - handoff.ts < 2 * ONLINE_MS) continue;
    handoff.checked = true;
    changed = true;
    // Rows written before this watch existed, or read after a long hub outage, are history.
    if (time - handoff.ts > 12 * ONLINE_MS) continue;
    if (state.handoffLog.slice(index + 1).some(row => row.project === handoff.project)) continue;
    // The record names a transcript, not a bus session, so look for the project's orchestrators.
    const orchestrators = Object.entries(state.peers)
      .filter(([session]) => isOrchestrator({ state }, handoff.project, session)).map(([, peer]) => peer);
    // A live session reports every minute even when idle. The old one can report for a while after
    // writing, so only a later sign of life counts.
    if (!orchestrators.length || orchestrators.some(peer => peer.lastSeen >= handoff.ts + ONLINE_MS)) continue;
    appendEvent("handoff.stranded", handoff.project, handoff.session, { handoffId: handoff.id,
      text: `${handoff.project} has no orchestrator: the last session handed off and no new one started.` });
  }
  return changed;
}
