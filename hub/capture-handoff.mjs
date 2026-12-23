import { projectOrchestrator } from "./project-lead.mjs";

export function wakeApprovedCapture(ctx, project, ids) {
  if (!ids.length) return;
  const lead = projectOrchestrator(ctx, project);
  if (lead.state === "absent") return;
  ctx.hubSend(lead.session,
    `Capture tickets approved and ready for hand-off: ${ids.map(id => `#${id}`).join(", ")}. Read the cards and take the next step.`, project);
}
