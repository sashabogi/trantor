import { readSideArea, writeSideArea, watchSideArea } from "../../../features/live/sideArea";
import { useCallback, useEffect, useRef, useState } from "react";
import { defaultBrowserMode } from "./browserMode";

export type BrowserPlacement = "side" | "wide";
export type BrowserPresentation = "closed" | BrowserPlacement;
const key = (project: string) => `trantor.browser.placement.${project}`;
function lastPlacement(project: string): BrowserPlacement {
  try {
    const saved = localStorage.getItem(key(project));
    if (saved === "side" || saved === "wide") return saved;
  } catch { /* The default still works without preference storage. */ }
  return defaultBrowserMode() === "wide" ? "wide" : "side";
}

export function useBrowserPresentation(project: string) {
  const last = useRef(new Map<string, BrowserPlacement>());
  const [held, setHeld] = useState<{ project: string; state: BrowserPresentation }>({ project, state: "closed" });
  const state = held.project === project ? held.state : "closed";
  const change = useCallback((next: BrowserPresentation) => {
    if (next !== "closed") {
      writeSideArea(project, { view: "browser", open: true, placement: next });
      last.current.set(project, next);
      try { localStorage.setItem(key(project), next); } catch { /* Keep the current placement in memory. */ }
    }
    setHeld({ project, state: next });
  }, [project]);
  useEffect(() => watchSideArea(project, area => {
    setHeld({ project, state: area.open && area.view === "browser" ? area.placement : "closed" });
  }), [project]);
  const open = useCallback(() => change(readSideArea(project).view === "browser" ? readSideArea(project).placement : last.current.get(project) ?? lastPlacement(project)), [change, project]);
  return { state, change, open };
}
