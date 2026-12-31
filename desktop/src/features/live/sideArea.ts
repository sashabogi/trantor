import { record, textOf, numberOf, stringsOf, type JsonRecord } from "./model";
export type SideArea = { open: boolean; view: "live" | "browser"; placement: "side" | "wide"; width: number; seen: string[]; dismissed: string[]; selected?: string };
export const SIDE_AREA_EVENT = "trantor:side-area";
const key = (project: string) => `trantor.live.area.${project}`;
export function readSideArea(project: string): SideArea {
  // SAFETY: localStorage is an untrusted JSON boundary; fields are narrowed below.
  let v: JsonRecord = {};
  try { v = record(JSON.parse(localStorage.getItem(key(project)) || "{}")); } catch { /* Start closed when storage is unavailable. */ }
  // SAFETY: validate the persisted width and IDs before constructing SideArea.
  return { selected: textOf(v.selected) || undefined, open: v.open === true, view: v.view === "browser" ? "browser" : "live", placement: v.placement === "wide" ? "wide" : "side", width: numberOf(v.width) ? Math.max(320, Math.min(1200, numberOf(v.width))) : 700, seen: stringsOf(v.seen).slice(-500), dismissed: stringsOf(v.dismissed).slice(-500) };
}
export function writeSideArea(project: string, patch: Partial<SideArea>) {
  const area = { ...readSideArea(project), ...patch };
  try {
    localStorage.setItem(key(project), JSON.stringify(area));
    localStorage.setItem(`trantor.v2.workspace.previewOpen.${project}`, String(area.open && area.view === "browser"));
  } catch { /* The event still updates this window. */ }
  window.dispatchEvent(new CustomEvent(SIDE_AREA_EVENT, { detail: { project, area } }));
  return area;
}
/** Somebody pressed for Live. It waits here while the Workspace isn't there yet, as when the press comes from the Board. */
const presses = new Map<string, boolean>();
export const pressLive = (project: string, all = false) => { presses.set(project, all); };
export const takeLivePress = (project: string) => {
  const pressed = presses.has(project), all = presses.get(project) === true;
  presses.delete(project);
  return { pressed, all };
};
export function watchSideArea(project: string, receive: (area: SideArea) => void) {
  const listener = (event: Event) => {
    // SAFETY: this event is written only by writeSideArea within this window.
    const detail = (event as CustomEvent<{ project: string; area: SideArea }>).detail;
    if (detail.project === project) receive(detail.area);
  };
  window.addEventListener(SIDE_AREA_EVENT, listener);
  return () => window.removeEventListener(SIDE_AREA_EVENT, listener);
}
