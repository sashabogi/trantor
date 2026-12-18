import { orchestratorPresence } from "./orchestrator.mjs";

export function wakeApprovedCapture(ctx, project, ids) {
  if (!ids.length) return;
  const presence = orchestratorPresence(ctx.state.peers, project, { now: ctx.now(), onlineMs: ctx.ONLINE_MS });
  if (presence.state === "absent") return;
  ctx.hubSend(presence.session,
    `Capture tickets approved and ready for hand-off: ${ids.map(id => `#${id}`).join(", ")}. Read the cards and take the next step.`, project);
}
