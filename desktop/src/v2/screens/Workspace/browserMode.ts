const key = "trantor.browser.defaultMode";
export type BrowserMode = "wide" | "column";
export function defaultBrowserMode(): BrowserMode {
  try { return localStorage.getItem(key) === "wide" ? "wide" : "column"; }
  catch { return "column"; }
}
export function saveBrowserMode(mode: BrowserMode) { localStorage.setItem(key, mode); }
