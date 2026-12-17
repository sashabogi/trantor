import { useEffect } from "react";
import type { HubClient, IntakeResult } from "../../shared/api/client";
import { refreshTasks } from "../../shared/tasks";

const starts = new Set<(project: string) => void>();

export function watchProjectStarts(listener: (project: string) => void) {
  starts.add(listener);
  return () => { starts.delete(listener); };
}

function started(project: string) {
  for (const listener of starts) listener(project);
}

export function intakeFiled(client: HubClient, result: IntakeResult) {
  if (result.started) started(result.project);
  void refreshTasks(client).catch(() => {});
}

export function useCaptureEvents(client: HubClient, addProject: (project: string) => void) {
  useEffect(() => watchProjectStarts(addProject), [addProject]);
  useEffect(() => client.streamEvents(event => {
    if (event.type === "intake.filed" && event.started && event.project) started(event.project);
    if (event.type === "intake.filed" || event.type === "capture.approved") {
      void refreshTasks(client).catch(() => {});
    }
  }), [client]);
}
