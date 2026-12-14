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

let pendingItem: string | null = null;
const itemWatchers = new Set<() => void>();

export function openInboxItem(key: string): void {
  pending = "";
  pendingItem = key;
  itemWatchers.forEach(wake => wake());
}

export function takeInboxItem(): string | null {
  const key = pendingItem;
  pendingItem = null;
  return key;
}

export function watchInboxItem(wake: () => void): () => void {
  itemWatchers.add(wake);
  return () => { itemWatchers.delete(wake); };
}
