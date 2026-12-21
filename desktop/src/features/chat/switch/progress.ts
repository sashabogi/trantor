import type { HandoffState } from "../../workspace/handoffState";
import { agentName, type SwitchRun } from "./state";

export function switchProgressText(run: SwitchRun, handoff?: HandoffState): string {
  const stage = run.stages[run.stages.length - 1];
  if (stage?.rollback) return `Restoring previous agent · ${stage.stage}`;
  // Handoff filenames carry creation seconds. An older claim must not advance a new switch.
  const stamp = handoff ? Number(handoff.id.slice(handoff.id.lastIndexOf("-") + 1)) : NaN;
  const current = handoff?.project === run.project && stamp >= Math.floor(run.startedAt / 1000);
  if (current && stage?.stage === `starting ${run.agent}`) {
    if (handoff?.state === "CLAIMED") return `${agentName(run.agent)} claimed the handoff · waiting for recap`;
    if (handoff?.state === "RECAPPED") return `${agentName(run.agent)} recapped · confirming switch`;
    if (handoff?.state === "FAILED") return `Handoff failed · ${handoff.reason || "no reason reported"}`;
  }
  return stage?.stage ?? "Preparing switch";
}
