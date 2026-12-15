import { useSyncExternalStore } from "react";

export const FLEET_PREFERENCES_KEY = "trantor.v2.fleet.preferences";
export type FleetPreferences = { adaptTopBar: boolean; allProjectsRoster: boolean; projectsInNewWindows: boolean };
const defaults: FleetPreferences = { adaptTopBar: true, allProjectsRoster: true, projectsInNewWindows: false };
const changed = "trantor:fleet-preferences";

function stored(): string | null {
  try { return localStorage.getItem(FLEET_PREFERENCES_KEY); } catch { return null; }
}
function parse(value: string | null): FleetPreferences {
  try {
    // SAFETY: persisted values are untrusted; each preference accepts only its explicit boolean override.
    const data = JSON.parse(value ?? "null") as Partial<FleetPreferences> | null;
    return { adaptTopBar: data?.adaptTopBar !== false, allProjectsRoster: data?.allProjectsRoster !== false, projectsInNewWindows: data?.projectsInNewWindows === true };
  } catch { return defaults; }
}
function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  window.addEventListener("storage", notify);
  return () => { window.removeEventListener(changed, notify); window.removeEventListener("storage", notify); };
}
export function useFleetPreferences(): FleetPreferences {
  return parse(useSyncExternalStore(subscribe, stored, () => null));
}
export function setFleetPreference(key: keyof FleetPreferences, enabled: boolean): boolean {
  try {
    localStorage.setItem(FLEET_PREFERENCES_KEY, JSON.stringify({ ...parse(stored()), [key]: enabled }));
    window.dispatchEvent(new Event(changed));
    return parse(stored())[key] === enabled;
  } catch { return false; }
}
