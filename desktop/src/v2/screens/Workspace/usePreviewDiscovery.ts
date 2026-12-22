import { useEffect, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { findServersEnabled, watchSessionPreferences } from "./chatColumnState";
import { confirmAnnouncement, previewScanner, previewStore, type ServerScan } from "./previewStore";
import type { SeatView } from "./seatModel";

const READ_MS = 15_000;
const SCAN_MS = 12_000;

// #17679: ask the app which processes serve this project, whatever they printed and wherever.
export function useLocalServers(project: string, enabled: boolean) {
  const wanted = useSyncExternalStore(watchSessionPreferences, findServersEnabled);
  useEffect(() => {
    if (!wanted) { previewStore.dropFound(project); return; }
    if (!enabled) return;
    let disposed = false;
    let busy = false;
    const active = () => !disposed && !document.hidden;
    const scan = async () => {
      if (busy || !active()) return;
      busy = true;
      try {
        const found = await invoke<ServerScan | null>("preview_servers", { project, trusted: previewStore.trusted(project) }).catch(() => null);
        if (found && active()) previewStore.found(project, found);
      } finally { busy = false; }
    };
    void scan();
    const timer = setInterval(scan, SCAN_MS);
    document.addEventListener("visibilitychange", scan);
    return () => { disposed = true; clearInterval(timer); document.removeEventListener("visibilitychange", scan); };
  }, [project, enabled, wanted]);
}

// No viewer is attached to a seat that hasn't been selected. A bounded read catches its announcement.
export function usePreviewDiscovery(project: string, seats: SeatView[], enabled: boolean) {
  const agents = JSON.stringify(seats.filter(s => !s.machine && !s.isHelper && !s.agentInfo && s.presence !== "offline").map(s => s.agent).sort());
  useEffect(() => {
    if (!enabled || agents === "[]") return;
    const names: string[] = JSON.parse(agents);
    let disposed = false;
    let busy = false;
    const active = () => !disposed && !document.hidden;
    const read = async () => {
      if (busy || !active()) return;
      busy = true;
      try {
        for (const seat of names) {
          if (!active()) break;
          const urls = await invoke<string[]>("preview_announcements", { project, seat }).catch(() => []);
          if (!active() || !urls?.length) continue;
          const scan = previewScanner((url, tool) => { void confirmAnnouncement(project, seat, url, tool, active); });
          for (const url of urls) scan("Local: " + url + "\n");
        }
      } finally { busy = false; }
    };
    void read();
    const timer = setInterval(read, READ_MS);
    document.addEventListener("visibilitychange", read);
    return () => { disposed = true; clearInterval(timer); document.removeEventListener("visibilitychange", read); };
  }, [project, agents, enabled]);
}
