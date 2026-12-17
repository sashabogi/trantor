import { invoke } from "@tauri-apps/api/core";
import { screenOf, type Screen } from "../routes";

export const LAYOUT_KEY = "trantor.v2.workspace.layout";
export const PROJECT_KEY = "trantor.v2.project";

type Workspace = { project: string; screen: Screen; layout: string | null };

export function checkpoint(project: string, screen: Screen, layout?: string) {
  let saved = layout ?? null;
  try { saved ??= localStorage.getItem(LAYOUT_KEY); } catch { /* storage unavailable */ }
  void invoke("hang_checkpoint", { workspace: { project, screen, layout: saved } }).catch(() => {});
}

// Restore before the shell reads its storage keys. The native snapshot belongs
// to this window alone and is consumed once, even under StrictMode.
export async function restoreWorkspace(pinned: string | null): Promise<Workspace | null> {
  const saved = await invoke<Workspace | null>("hang_restore").catch(() => null);
  if (!saved || !screenOf(saved.screen) || (pinned && pinned !== saved.project)) return null;
  try {
    if (!pinned && saved.project) localStorage.setItem(PROJECT_KEY, saved.project);
    if (saved.layout === "grid" || saved.layout === "split" || saved.layout === "focus") {
      localStorage.setItem(LAYOUT_KEY, saved.layout);
    }
  } catch { /* continue with the existing session defaults */ }
  return saved;
}
