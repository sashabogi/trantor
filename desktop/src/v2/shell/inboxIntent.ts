// #14590: a one-shot "open the Inbox on this project" from the lens row's decisions button.
let pending: string | null = null;

export function setInboxProject(project: string): void {
  pending = project;
}

/** Returns the waiting project and clears it, so it fires once. */
export function takeInboxProject(): string | null {
  const project = pending;
  pending = null;
  return project;
}
