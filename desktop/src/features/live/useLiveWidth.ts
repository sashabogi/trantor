import { CHROME, MINIMA, RAIL } from "../../v2/ui/layoutAllocator";
import type { ColumnFrame } from "../../v2/screens/Workspace/SideColumn";

export const MIN_LIVE = 320;
/** The chat keeps its own minimum beside Live, as it does beside the browser. The wish itself is not changed.
 *  Live and the browser each keep their own width: a phone-sized browser must not shrink a model. */
export function fitLiveWidth(wish: number, workspace: number, files: Pick<ColumnFrame, "placement" | "width">): number {
  const left = files.placement === "open" ? files.width : RAIL.left;
  return Math.max(MIN_LIVE, Math.min(wish, workspace - CHROME - left - MINIMA.center));
}
