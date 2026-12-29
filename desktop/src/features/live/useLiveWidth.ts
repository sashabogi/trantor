import { useEffect } from "react";
import { readSizes, savePreviewWidth } from "../../v2/screens/Workspace/layoutState";
import { useShellMode } from "../../v2/shell/shellMode";
import type { SideArea } from "./sideArea";
export function useLiveWidth(project: string, area: SideArea, change: (patch: Partial<SideArea>) => void) {
  const mode = useShellMode();
  useEffect(() => {
    if (area.view === "live" && readSizes(project, mode, "preview").chat !== area.width) savePreviewWidth(project, mode, area.width);
  }, [project, mode, area.view, area.width]);
  useEffect(() => {
    const changed = () => {
      const width = readSizes(project, mode, "preview").chat;
      if (area.view === "browser" && width !== area.width) change({ width });
    };
    window.addEventListener("v2-layout-size", changed);
    return () => window.removeEventListener("v2-layout-size", changed);
  }, [project, mode, area.view, area.width, change]);
}
