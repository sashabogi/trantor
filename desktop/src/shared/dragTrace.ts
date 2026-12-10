import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";

type DragPhase = "enter" | "over" | "drop" | "leave";
type Point = { x: number; y: number };
type DragEvent = { type: DragPhase; position?: Point };

// #15451: compare frontend receipt with native delivery without logging every drag update.
export function createDragTrace(listener: string, write = (line: string) => {
  void invoke("app_log", { line }).catch(() => {});
}, readScale = () => getCurrentWindow().scaleFactor()) {
  const seen = new Set<DragPhase>();
  let lastPoint: Point | undefined;
  return async (event: DragEvent) => {
    if ((event.type === "enter" || event.type === "over") && (seen.has("drop") || seen.has("leave"))) {
      seen.clear();
      lastPoint = undefined;
    }
    if (event.position) lastPoint = { ...event.position };
    if (seen.has(event.type)) return;
    seen.add(event.type);
    const point = event.position ?? lastPoint;
    const detail = `phase=${event.type} point=${point ? `${point.x},${point.y}` : "unknown"} point_source=${event.position ? "event" : point ? "last" : "none"} dpr=${window.devicePixelRatio}`;
    let scale: number | "unknown" = "unknown";
    try { scale = await readScale(); } catch { /* Native scale can be unavailable during window teardown. */ }
    write(`drag #15451 frontend ${listener} ${detail} scale=${scale}`);
  };
}
