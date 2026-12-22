import { invoke } from "@tauri-apps/api/core";
import { emit } from "@tauri-apps/api/event";
import { BROWSER_REVEAL_EVENT, type BrowserState } from "../screens/Workspace/browserModel";

// Read before opening so a first chat link creates a page even before the tab has mounted.
export async function openInBrowserTab(project: string, url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) return;
  const state = await invoke<BrowserState>("browser_state", { project });
  await invoke(state.pages.length ? "browser_navigate" : "browser_new_page", { project, url });
  await emit(BROWSER_REVEAL_EVENT, { project });
}

/** #17679: opens a server Trantor found, only when the browser has no page. Only its front page: an
 *  announced path or query can be a one-time link. Resolves to whether it opened. */
export async function openFoundServer(project: string, url: string): Promise<boolean> {
  const front = new URL("/", url);
  // A certificate made on this Mac would show an error page, so https waits for a click.
  if (front.protocol !== "http:") return false;
  const opened = await invoke<boolean | null>("browser_open_found", { project, url: front.href });
  if (opened) await emit(BROWSER_REVEAL_EVENT, { project });
  return opened === true;
}
