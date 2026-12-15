import { useSyncExternalStore } from "react";

export const OMNIBOX_SOURCES_KEY = "trantor.v2.omnibox.sources";
export const SOURCE_KEYS = ["tabs", "files", "urls", "agents"] as const;
export const SOURCE_LABELS = { tabs: "Open tabs", files: "Project files", urls: "URLs", agents: "Agents" } as const;
export type OmniboxSource = keyof typeof SOURCE_LABELS;
export type OmniboxSources = { tabs: boolean; files: boolean; urls: boolean; agents: boolean };
const defaults: OmniboxSources = { tabs: true, files: true, urls: true, agents: true };
const changed = "trantor:omnibox-sources";

function stored(): string | null {
  try { return localStorage.getItem(OMNIBOX_SOURCES_KEY); } catch { return null; }
}
function parse(value: string | null): OmniboxSources {
  try {
    // SAFETY: stored values are untrusted; only literal false disables a source.
    const data = JSON.parse(value ?? "null") as Partial<OmniboxSources> | null;
    return { tabs: data?.tabs !== false, files: data?.files !== false, urls: data?.urls !== false, agents: data?.agents !== false };
  } catch { return defaults; }
}
function subscribe(notify: () => void) {
  window.addEventListener(changed, notify);
  window.addEventListener("storage", notify);
  return () => { window.removeEventListener(changed, notify); window.removeEventListener("storage", notify); };
}
export function useOmniboxSources(): OmniboxSources {
  return parse(useSyncExternalStore(subscribe, stored, () => null));
}
export function setOmniboxSource(source: OmniboxSource, enabled: boolean): boolean {
  try {
    localStorage.setItem(OMNIBOX_SOURCES_KEY, JSON.stringify({ ...parse(stored()), [source]: enabled }));
    window.dispatchEvent(new Event(changed));
    return parse(stored())[source] === enabled;
  } catch { return false; }
}
