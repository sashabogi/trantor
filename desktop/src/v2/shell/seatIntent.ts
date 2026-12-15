// One-shot "focus this seat's tab in Workspace" intent (same pattern as boardIntent and openIntent).
// BottomBar (and the Cmd-J jump palette) sets it before navigating to Workspace; WorkspaceScreen
// consumes it on mount or immediately via watchWorkspaceSeat when already showing that project.
const pending = new Map<string, { seat: string; face?: "terminal" }>();
const watchers = new Map<string, Set<() => void>>();

/** Queue a seat focus for `project` (`seat` may be a tab key, session id, agent name, or `"__orchestrator__"`). */
export function openWorkspaceSeat(project: string, seat: string, face?: "terminal"): void {
  if (!project || !seat) return;
  pending.set(project, { seat, face });
  watchers.get(project)?.forEach(wake => wake());
}

/** Read the queued seat target for `project` without clearing it. */
export function peekWorkspaceSeat(project: string): string | null {
  return pending.get(project)?.seat ?? null;
}

export function workspaceSeatFace(project: string): "terminal" | undefined {
  return pending.get(project)?.face;
}

/** Return the queued seat target for `project` and clear it so it fires once. */
export function takeWorkspaceSeat(project: string): string | null {
  const seat = pending.get(project)?.seat ?? null;
  pending.delete(project);
  return seat;
}

/** Subscribe to seat-focus requests for `project`; returns the unsubscribe callback. */
export function watchWorkspaceSeat(project: string, wake: () => void): () => void {
  const set = watchers.get(project) ?? new Set<() => void>();
  set.add(wake);
  watchers.set(project, set);
  return () => { set.delete(wake); };
}
