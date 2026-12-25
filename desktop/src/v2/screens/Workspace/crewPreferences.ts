import { useSyncExternalStore } from "react";

export const CREW_PREFERENCES_KEY = "trantor.v2.crew.preferences";
/** `machine` was the default machine before the CLI had one (#18236). It counts only while seatMachine is unset. */
export type CrewPreferences = { visible: boolean; machine: string };
const changed = "trantor:crew-preferences";
function stored(): string | null {
  try { return localStorage.getItem(CREW_PREFERENCES_KEY); } catch { return null; }
}
function parse(raw: string | null): CrewPreferences {
  try {
    // SAFETY: persisted settings are validated before use.
    const value = JSON.parse(raw ?? "null") as Partial<CrewPreferences> | null;
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: storage is an untrusted I/O boundary; reject a non-string machine instead of passing it to the CLI.
    return { visible: value?.visible !== false, machine: typeof value?.machine === "string" ? value.machine : "" };
  } catch { return { visible: true, machine: "" }; }
}
function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  window.addEventListener("storage", notify);
  return () => { window.removeEventListener(changed, notify); window.removeEventListener("storage", notify); };
}
export function useCrewPreferences(): CrewPreferences {
  return parse(useSyncExternalStore(subscribe, stored, () => null));
}
export function saveCrewPreferences(value: CrewPreferences): boolean {
  try {
    localStorage.setItem(CREW_PREFERENCES_KEY, JSON.stringify(value));
    window.dispatchEvent(new Event(changed));
    const saved = parse(stored());
    return saved.visible === value.visible && saved.machine === value.machine;
  } catch { return false; }
}
