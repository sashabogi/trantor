import { useSyncExternalStore } from "react";

export const LEARNING_RAIL_KEY = "trantor.v2.rail.learning";
const changed = "trantor:learning-rail";
function read() {
  try { return localStorage.getItem(LEARNING_RAIL_KEY) !== "false"; } catch { return true; }
}
function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  window.addEventListener("storage", notify);
  return () => { window.removeEventListener(changed, notify); window.removeEventListener("storage", notify); };
}
export function useLearningRail() { return useSyncExternalStore(subscribe, read, () => true); }
export function setLearningRail(visible: boolean): boolean {
  try {
    localStorage.setItem(LEARNING_RAIL_KEY, String(visible));
    window.dispatchEvent(new Event(changed));
    return read() === visible;
  } catch { return false; }
}
