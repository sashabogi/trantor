import { useSyncExternalStore } from "react";

const KEY = "trantor.terminal.plain-drag";
const listeners = new Set<() => void>();
export function plainDragEnabled() { return localStorage.getItem(KEY) === "on"; }
export function setPlainDragEnabled(enabled: boolean) {
  localStorage.setItem(KEY, enabled ? "on" : "off");
  listeners.forEach(listener => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => { listeners.delete(listener); window.removeEventListener("storage", listener); };
}
export function usePlainDragEnabled() { return useSyncExternalStore(subscribe, plainDragEnabled); }
