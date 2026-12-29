import type { LiveItem } from "./model";
const eventName = "trantor:live-project-sign";
export type ProjectSign = { base: string; project: string; state: LiveItem["state"] | null };
export function publishProjectSign(base: string, project: string, items: LiveItem[]) {
  const state = items.some(i => i.state === "running") ? "running" : items[0]?.state ?? null;
  window.dispatchEvent(new CustomEvent<ProjectSign>(eventName, { detail: { base, project, state } }));
}
export function watchProjectSign(receive: (value: ProjectSign) => void) {
  // SAFETY: this in-window event is emitted only by publishProjectSign above.
  const listener = (event: Event) => receive((event as CustomEvent<ProjectSign>).detail);
  window.addEventListener(eventName, listener);
  return () => window.removeEventListener(eventName, listener);
}
