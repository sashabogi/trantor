import { readMode } from "../../shell/shellMode";
import { readSizes, savePreviewWidth } from "./layoutState";
import type { BrowserDevice } from "./browserModel";

// Leave an 8px gutter on each side of the native device frame.
export const DEVICE_COLUMN_CHROME = 16;
export function resizeBrowserColumn(project: string, device: BrowserDevice | null): void {
  const mode = readMode();
  const key = `trantor.browser.desktopWidth.${mode}.${project}`;
  const current = readSizes(project, mode, "preview").chat;
  let desktop = 0;
  try { desktop = Number(localStorage.getItem(key)); } catch { /* The current width is still usable. */ }
  if (device) {
    if (!(desktop > 0)) {
      try { localStorage.setItem(key, String(current)); } catch { /* Resizing still works for this session. */ }
    }
    savePreviewWidth(project, mode, device.w + DEVICE_COLUMN_CHROME);
  } else if (desktop > 0) {
    savePreviewWidth(project, mode, desktop);
    try { localStorage.setItem(key, ""); } catch { /* The live width has already been restored. */ }
  }
}
