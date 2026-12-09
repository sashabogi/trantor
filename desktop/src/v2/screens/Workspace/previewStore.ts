import { invoke } from "@tauri-apps/api/core";
import { ago } from "../../../shared/time";
import type { BrowserPreview } from "./browserModel";

export type SeatPreview = BrowserPreview & { seat: string; label: string; tool: string; started: number; offered: boolean; machine?: string };
const EMPTY: SeatPreview[] = [];
export type OriginAlive = (host: string, port: number) => Promise<boolean>;

// #14755: two missed probes in a row retire a chip, so a dev server restarting on save keeps its chip.
export const PREVIEW_PROBE_MS = 4_000;
const PREVIEW_PROBE_MISSES = 2;

// The webview CSP blocks fetch to dev ports; the app connects to the loopback port instead.
export const previewOriginAlive: OriginAlive = (host, port) => invoke<boolean>("preview_origin_alive", { host, port });

const originOf = (url: string) => new URL(url).origin;
// Only a chip on screen for a server on this Mac is probed: a remote seat's loopback is not ours to reach.
const probed = (p: SeatPreview) => p.offered && p.running && !p.machine;
export const previewNeedsProbe = (items: SeatPreview[]) => items.some(probed);

export function createPreviewStore() {
  const projects = new Map<string, SeatPreview[]>();
  const listeners = new Set<() => void>();
  const misses = new Map<string, number>();
  const inFlight = new Set<string>();
  const read = (project: string) => projects.get(project) ?? EMPTY;
  const publish = (project: string, items: SeatPreview[]) => {
    projects.set(project, items);
    for (const notify of listeners) notify();
  };
  return {
    read,
    subscribe: (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; },
    detect(project: string, seat: string, label: string, url: string, tool: string, machine?: string) {
      // One offer per server: two paths on the same origin are one dev server.
      const origin = originOf(url);
      if (read(project).some(p => p.seat === seat && originOf(p.url) === origin)) return;
      publish(project, [...read(project), { url, seat, label, tool, machine, started: Date.now(), note: "", running: true, offered: true }]);
    },
    end(project: string, seat: string) {
      if (!read(project).some(p => p.seat === seat && p.running)) return;
      publish(project, read(project).map(p => p.seat === seat ? { ...p, running: false, offered: false } : p));
    },
    opened(project: string, seat: string, url: string) {
      publish(project, read(project).map(p => p.seat === seat && p.url === url ? { ...p, offered: false } : p));
    },
    // One connect per origin per round, never two in flight for the same origin, whatever the seat count.
    async probe(project: string, alive: OriginAlive = previewOriginAlive) {
      const origins = [...new Set(read(project).filter(probed).map(p => originOf(p.url)))];
      await Promise.all(origins.map(async origin => {
        const key = `${project}\n${origin}`;
        if (inFlight.has(key)) return;
        inFlight.add(key);
        try {
          const { hostname, port, protocol } = new URL(origin);
          const answered = await alive(hostname, Number(port) || (protocol === "https:" ? 443 : 80)).catch(() => true);
          if (answered) { misses.delete(key); return; }
          const missed = (misses.get(key) ?? 0) + 1;
          if (missed < PREVIEW_PROBE_MISSES) { misses.set(key, missed); return; }
          misses.delete(key);
          publish(project, read(project).filter(p => !(probed(p) && originOf(p.url) === origin)));
        } finally {
          inFlight.delete(key);
        }
      }));
    },
  };
}
export const previewStore = createPreviewStore();
export type PreviewStore = ReturnType<typeof createPreviewStore>;
export const previewChipLabel = (p: SeatPreview): string => `Open ${new URL(p.url).host} in Browser`;
export const previewNote = (p: SeatPreview): string => `${p.tool}, started by ${p.label} ${ago(p.started)}${p.running ? "" : ", stopped"}`;

// A server announces its address ("Local:", "ready on", "listening at"); a curl call or a log line that
// merely mentions a loopback URL is not a preview (#14687: three hub/API URLs became three chips).
const ANNOUNCED = /\b(?:local|ready|listening|running|started|serving|server|available)\b[^\n]*$/i;

// Carry only an unfinished line across chunks; ANSI colours may split both names and URLs.
export function previewScanner(found: (url: string, tool: string) => void) {
  let tail = "";
  let tool = "dev server";
  const seen = new Set<string>();
  return (chunk: string) => {
    const text = (tail + chunk).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
    const pattern = /\b(vite|next(?:\.js)?|astro|webpack|nuxt)\b|https?:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}(?:\/[^\s\x1b<>"']*)?(?=[\s\x1b<>"'),;]|$)/gi;
    for (const match of text.matchAll(pattern)) {
      if (match[1]) { tool = match[1].toLowerCase(); continue; }
      // Wait for a delimiter: a chunk may stop halfway through the port or pathname.
      if (match.index + match[0].length === text.length) continue;
      const url = match[0].replace(/[),.;]+$/, "");
      if (!ANNOUNCED.test(text.slice(text.lastIndexOf("\n", match.index) + 1, match.index))) continue;
      try {
        const parsed = new URL(url);
        if (seen.has(parsed.href)) continue;
        seen.add(parsed.href);
        found(parsed.href, tool);
      } catch { /* A malformed port in terminal output is not a preview. */ }
    }
    tail = text.slice(text.lastIndexOf("\n") + 1).slice(-2048);
  };
}
