import { useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { hubForProject, type HubClient, type IntakeResult } from "../../shared/api/client";
import { refreshTasks } from "../../shared/tasks";

const starts = new Set<(project: string) => void>();
const releases = new Set<(project: string, card: number, base?: string) => void>();

export function watchProjectStarts(listener: (project: string) => void) {
  starts.add(listener);
  return () => { starts.delete(listener); };
}

function started(project: string) {
  for (const listener of starts) listener(project);
}

export function captureReleased(client: HubClient, project: string, card: number) {
  for (const listener of releases) listener(project, card, client.baseUrl);
}

export function intakeFiled(client: HubClient, result: IntakeResult) {
  if (result.started) started(result.project);
  if (result.approval === "auto") {
    for (const ticket of result.tickets) {
      if (!ticket.needs_approval) captureReleased(client, result.project, ticket.card);
    }
  }
  void refreshTasks(client).catch(() => {});
}

type Wake = (project: string, card: number) => Promise<boolean>;

// One main window owns wakes. The signed response and the hub stream can arrive
// in either order, and several tickets in a single hand-off need just one pane.
export function captureWake(wake: Wake, report: (message: string) => void, policy: HubClient["policy"]) {
  const seen = new Set<string>();
  const checking = new Set<string>();
  return async (project: string, card: number, base?: string) => {
    const key = `${project}#${card}`;
    if (seen.has(key)) return;
    if (base) {
      try {
        const pin = await hubForProject(project);
        if (pin.replace(/\/+$/, "") !== base.replace(/\/+$/, "")) return;
      } catch (reason) {
        report(`Could not verify the hub for ${project}: ${String(reason)}`);
        return;
      }
      if (seen.has(key)) return;
    }
    seen.add(key);
    if (checking.has(project)) return;
    checking.add(project);
    try {
      const live = await invoke<Record<string, string>>("orchestrator_states");
      if (!Object.prototype.hasOwnProperty.call(live, project)) {
        const { autonomy } = await policy();
        if ((autonomy[project] ?? autonomy["*"]) === 4) await wake(project, card);
      }
    } catch (reason) {
      seen.delete(key);
      report(`Could not start ${project}: ${String(reason)}`);
    } finally { checking.delete(project); }
  };
}

export function useCaptureEvents(client: HubClient, addProject: (project: string) => void,
  wake: Wake | undefined, report: (message: string) => void) {
  useEffect(() => watchProjectStarts(addProject), [addProject]);
  useEffect(() => {
    const release = wake && captureWake(wake, report, () => client.policy());
    if (release) releases.add(release);
    const off = client.streamEvents(event => {
      if (event.type === "intake.filed" && event.started && event.project) started(event.project);
      const created = event.type === "created" && event.source === "capture";
      if (event.type === "intake.filed" || event.type === "capture.approved" || created) {
        void refreshTasks(client).catch(() => {});
      }
      // Explicit false is emitted only for verified Capture keys in AUTO projects.
      if (event.project && event.taskId && (event.type === "capture.approved" || (created && event.needsApproval === false))) {
        void release?.(event.project, event.taskId);
      }
    });
    return () => { off(); if (release) releases.delete(release); };
  }, [client, wake, report]);
}
