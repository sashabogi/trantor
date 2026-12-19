import { standingAge } from "../lib/doctor-standing.mjs";
import { captureWaiting } from "./capture-waiting.mjs";
import { orchestratorPresence } from "./orchestrator.mjs";

const TESTING_WAIT_MS = 4 * 60 * 60 * 1000;

// #17326 A move opens the episode. Notes, same-status history and presence changes
// leave it standing. A new entry timestamp catches even a round trip between scans.
export function staleTesting(ctx, task) {
  if (task.status !== "testing" || task.needsApproval || task.kind === "request") return null;
  const since = task.history?.findLast(row => row.to === "testing" && row.from !== row.to)?.ts ?? task.ts;
  const now = ctx.now();
  if (!Number.isFinite(since) || now - since <= TESTING_WAIT_MS) return null;
  const presence = orchestratorPresence(ctx.state.peers, task.project, { now, onlineMs: ctx.ONLINE_MS });
  if (presence.state === "absent") return null;
  if (task.source === "capture" && captureWaiting(ctx, task).waiting_on !== "orchestrator") return null;
  return { since, session: presence.session, age: standingAge(now - since) };
}
