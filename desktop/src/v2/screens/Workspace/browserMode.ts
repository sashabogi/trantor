const key = "trantor.browser.defaultMode";
export type BrowserMode = "wide" | "column";
export function defaultBrowserMode(): BrowserMode {
  try { return localStorage.getItem(key) === "column" ? "column" : "wide"; }
  catch { return "wide"; }
}
export function saveBrowserMode(mode: BrowserMode) { localStorage.setItem(key, mode); }
