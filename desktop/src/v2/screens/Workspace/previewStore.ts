import { invoke } from "@tauri-apps/api/core";
import { ago } from "../../../shared/time";
import type { BrowserPreview } from "./browserModel";

export type SeatPreview = BrowserPreview & { seat: string; label: string; tool: string; started: number; offered: boolean; machine?: string; log?: string; exitCode?: number };
const EMPTY: SeatPreview[] = [];
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
export type OriginAlive = (host: string, port: number) => Promise<boolean>;

// #14755: two missed probes in a row retire a chip, so a dev server restarting on save keeps its chip.
export const PREVIEW_PROBE_MS = 4_000;
const PREVIEW_PROBE_MISSES = 2;

// The webview CSP blocks fetch to dev ports; the app connects to the loopback port instead.
export const previewOriginAlive: OriginAlive = (host, port) => invoke<boolean>("preview_origin_alive", { host, port });

export const originOf = (url: string) => new URL(url).origin;
// The preview keeps its liveness check after its chip is consumed. Only local loopback is reachable.
const probed = (p: SeatPreview) => p.running && !p.machine;
export const previewNeedsProbe = (items: SeatPreview[]) => items.some(probed);

export function createPreviewStore() {
  const projects = new Map<string, SeatPreview[]>();
  const listeners = new Set<() => void>();
  const misses = new Map<string, number>();
  const inFlight = new Set<string>();
  const output = new Map<string, string>();
  const logKey = (project: string, seat: string) => project + "\n" + seat;
  const stopped = (project: string, p: SeatPreview): SeatPreview => {
    const log = output.get(logKey(project, p.seat));
    // Only a server-specific line can supply an exit code. A probe never reports one.
    const exit = log?.match(/^\s*(?:dev server|server|vite|next(?:\.js)?|astro|webpack|nuxt) (?:process )?exited with (?:exit )?code (\d+)\b/im);
    const single = read(project).filter(item => item.running && item.seat === p.seat).length === 1;
    return { ...p, running: false, offered: false, log, exitCode: single && exit ? Number(exit[1]) : undefined };
  };
  const read = (project: string) => projects.get(project) ?? EMPTY;
  const publish = (project: string, items: SeatPreview[]) => {
    projects.set(project, items);
    for (const notify of listeners) notify();
  };
  return {
    read,
    projects: () => [...projects.keys()],
    subscribe: (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; },
    append(project: string, seat: string, text: string) {
      if (!read(project).some(p => p.running && p.seat === seat)) return;
      const key = logKey(project, seat);
      output.set(key, stripAnsi(((output.get(key) ?? "") + text).slice(-8192)));
    },
    detect(project: string, seat: string, label: string, url: string, tool: string, machine?: string) {
      // One offer per server: two paths on the same origin are one dev server.
      const origin = originOf(url);
      const same = (p: SeatPreview) => p.seat === seat && originOf(p.url) === origin;
      if (read(project).some(p => same(p) && p.running)) return;
      output.delete(logKey(project, seat));
      misses.delete(project + "\n" + origin);
      publish(project, [...read(project).filter(p => !same(p)), { url, seat, label, tool, machine, started: Date.now(), note: "", running: true, offered: true }]);
    },
    end(project: string, seat: string) {
      if (!read(project).some(p => p.seat === seat && p.running)) return;
      publish(project, read(project).map(p => p.seat === seat && p.running ? stopped(project, p) : p));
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
          publish(project, read(project).map(p => probed(p) && originOf(p.url) === origin
            ? stopped(project, p) : p));
        } finally {
          inFlight.delete(key);
        }
      }));
    },
  };
}
export const previewStore = createPreviewStore();
export type PhonePreviewTarget = { seat: string; url: string; title: string };
type SendPhoneTargets = (project: string, targets: PhonePreviewTarget[]) => Promise<void>;
export function connectPhonePreviews(store: PreviewStore, send: SendPhoneTargets = (project, targets) => invoke<void>("phone_preview_targets", { project, targets })) {
  return store.subscribe(() => {
    for (const project of store.projects()) {
      const targets = store.read(project).filter(p => p.running && !p.machine)
        .map(p => ({ seat: p.seat, url: p.url, title: `${p.label}: ${p.tool}` }));
      void send(project, targets).catch(error => console.error("Phone preview targets", error));
    }
  });
}
connectPhonePreviews(previewStore);
export type PreviewStore = ReturnType<typeof createPreviewStore>;
export const previewChipLabel = (p: SeatPreview): string => `Open ${new URL(p.url).host} in Browser`;
export const previewNote = (p: SeatPreview): string => `${p.tool}, started by ${p.label} ${ago(p.started)}${p.running ? "" : ", stopped"}`;

// A server announces its address ("Local:", "ready on", "listening at"); a curl call or a log line that
// merely mentions a loopback URL is not a preview (#14687: three hub/API URLs became three chips).
const ANNOUNCED = /\b(?:local|ready|listening|running|started|serving|server|available)\b[^\n]*$/i;

// Carry only an unfinished line across chunks; ANSI colours may split both names and URLs.
export function previewScanner(found: (url: string, tool: string) => void, repeat = false) {
  let tail = "";
  let tool = "dev server";
  const seen = new Set<string>();
  return (chunk: string) => {
    const text = stripAnsi(tail + chunk);
    const pattern = /\b(vite|next(?:\.js)?|astro|webpack|nuxt)\b|https?:\/\/(?:localhost|127\.0\.0\.1):\d{1,5}(?:\/[^\s\x1b<>"']*)?(?=[\s\x1b<>"'),;]|$)/gi;
    for (const match of text.matchAll(pattern)) {
      if (match[1]) { tool = match[1].toLowerCase(); continue; }
      // Wait for a delimiter: a chunk may stop halfway through the port or pathname.
      if (match.index + match[0].length === text.length) continue;
      const url = match[0].replace(/[),.;]+$/, "");
      if (!ANNOUNCED.test(text.slice(text.lastIndexOf("\n", match.index) + 1, match.index))) continue;
      try {
        const parsed = new URL(url);
        if (!repeat && seen.has(parsed.href)) continue;
        if (!repeat) seen.add(parsed.href);
        found(parsed.href, tool);
      } catch { /* A malformed port in terminal output is not a preview. */ }
    }
    tail = text.slice(text.lastIndexOf("\n") + 1).slice(-2048);
  };
}

export const CHECKOUT_SEAT = "orchestrator";
export const previewName = (p: SeatPreview) => p.seat === CHECKOUT_SEAT ? "main checkout" : p.label;
export const previewPort = (p: SeatPreview) => {
  const url = new URL(p.url);
  return url.port || (url.protocol === "https:" ? "443" : "80");
};

// A snapshot or reattached PTY may replay an old launch line. Confirm before reviving a stopped server.
export async function confirmAnnouncement(project: string, seat: string, url: string, tool: string, current: () => boolean,
  store = previewStore) {
  const origin = originOf(url);
  if (store.read(project).some(p => p.seat === seat && p.running && originOf(p.url) === origin)) return;
  const address = new URL(url);
  const alive = await previewOriginAlive(address.hostname, Number(address.port) || (address.protocol === "https:" ? 443 : 80)).catch(() => false);
  if (alive && current()) store.detect(project, seat, seat, url, tool);
}

export function observePreviewOutput(project: string, seat: string, machine?: string, store = previewStore) {
  const decoder = new TextDecoder();
  const scan = previewScanner((url, tool) => {
    const previous = store.read(project).find(p => p.seat === seat && originOf(p.url) === originOf(url));
    if (!previous || machine) store.detect(project, seat, seat, url, tool, machine);
    else if (!previous.running) void confirmAnnouncement(project, seat, url, tool, () => true, store);
  }, true);
  return (bytes: Uint8Array) => {
    const text = decoder.decode(bytes, { stream: true });
    scan(text);
    store.append(project, seat, text);
  };
}
