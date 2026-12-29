import { useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { BrowserState } from "../../v2/screens/Workspace/browserModel";
import type { LiveItem } from "./model";
export function LivePage({ item, children }: { item: LiveItem; children: ReactNode }) {
  const [error, setError] = useState("");
  useEffect(() => {
    let alive = true;
    const show = async () => {
      if (!item.url) return;
      const url = new URL(item.url);
      if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("This page must be on this Mac.");
      const state = await invoke<BrowserState>("browser_state", { project: item.project });
      if (!alive || state.url === item.url) return;
      await invoke(state.pages.length ? "browser_navigate" : "browser_new_page", { project: item.project, url: item.url });
    };
    void show().catch(() => { if (alive) setError("This page could not open. You can try it in Browser."); });
    return () => { alive = false; };
  }, [item.project, item.url]);
  return <div className="live-page">{error && <p role="alert">{error}</p>}{children}</div>;
}
