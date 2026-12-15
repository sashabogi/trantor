import { invoke } from "@tauri-apps/api/core";

/** Native project windows carry their immutable project in their own app URL. */
export function windowProject(search = window.location.search): string | null {
  return new URLSearchParams(search).get("project") || null;
}

export function openProjectWindow(project: string): Promise<string> {
  return invoke<string>("project_window_open", { project });
}

export function focusProjectWindow(project: string): Promise<boolean> {
  return invoke<boolean>("project_window_focus", { project });
}

export function opensProjectWindow(pinned: string | null, project: string | undefined, byDefault: boolean): boolean {
  return !!project && (pinned ? project !== pinned : byDefault);
}
