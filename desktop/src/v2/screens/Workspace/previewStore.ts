import { invoke } from "@tauri-apps/api/core";
import { ago } from "../../../shared/time";
import type { BrowserPreview } from "./browserModel";

export type SeatPreview = BrowserPreview & { seat: string; label: string; tool: string; started: number; offered: boolean; machine?: string; log?: string; exitCode?: number;
  /** #17679: the port a process holds, once discovery has seen it. The url may be a proxy's name for it. */
  port?: number;
  /** A terminal printed this address, so it stays when finding servers by process is turned off. */
  announced?: boolean;
  /** The loopback address it answers on, and whether another program has the same port on another. */
  address?: string;
  shared?: boolean;
  /** It came back after a stop, so its open page may be out of date. */
  returned?: boolean };
export type LocalServer = { seat: string; port: number; url: string; tool: string; address: string; shared: boolean };
/** One native scan: the pages found, and ports that listen but have not answered yet. */
export type ServerScan = { servers: LocalServer[]; waiting: number[] };
const EMPTY: SeatPreview[] = [];
const stripAnsi = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
export type OriginAlive = (host: string, port: number) => Promise<boolean>;

// #14755: two missed probes in a row retire a chip, so a dev server restarting on save keeps its chip.
export const PREVIEW_PROBE_MS = 4_000;
const PREVIEW_PROBE_MISSES = 2;

// The webview CSP blocks fetch to dev ports; the app connects to the loopback port instead.
export const previewOriginAlive: OriginAlive = (host, port) => invoke<boolean>("preview_origin_alive", { host, port });

const portOf = (url: URL) => Number(url.port) || (url.protocol === "https:" ? 443 : 80);
const PLAIN_HOST = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/;
const plainHost = (url: string) => PLAIN_HOST.test(new URL(url).hostname);
/** One key per server: the usual names for loopback share a port, any other host is its own. */
const serverKey = (url: string) => {
  const parsed = new URL(url);
  return `${plainHost(url) ? "" : parsed.hostname}:${portOf(parsed)}`;
};
const literalHost = (address: string) => address.includes(":") ? `[${address}]` : address;
/** The server's own address, never a proxy's name for it. */
const ownUrl = (p: SeatPreview) => `http://${p.shared && p.address ? literalHost(p.address) : "localhost"}:${p.port}/`;
/** Whether an address is this preview's server, by its own address or by the port behind it. */
export const servesUrl = (p: SeatPreview, url: string) => {
  const key = serverKey(url);
  const host = new URL(url).hostname;
  // 127.0.0.1 and ::1 can be two programs on one port.
  if (p.shared && p.address && plainHost(url) && host !== "localhost" && host !== literalHost(p.address)) return false;
  return !p.machine && (serverKey(p.url) === key || (p.port !== undefined && key === `:${p.port}`));
};
/** The addresses a page of this server may be open on. */
export const serverUrls = (p: SeatPreview) => p.port === undefined ? [p.url] : [p.url, ownUrl(p)];
const isServer = (p: SeatPreview, server: LocalServer) => {
  if (p.machine) return false;
  if (p.port !== undefined) return p.port === server.port && (p.address === server.address || (!p.shared && !server.shared));
  if (server.shared && plainHost(p.url)) {
    return portOf(new URL(p.url)) === server.port && ["localhost", literalHost(server.address)].includes(new URL(p.url).hostname);
  }
  return servesUrl(p, server.url) || servesUrl(p, `http://localhost:${server.port}/`);
};
/** Stable while a server runs, new after it restarts. */
export const previewKey = (p: SeatPreview) => `${p.started} ${serverKey(p.url)} ${p.address ?? ""}`;
export const originOf = (url: string) => new URL(url).origin;
// A proxy can answer for a server that is gone, so a named address is checked at its own port.
const probeOrigin = (p: SeatPreview) => p.port !== undefined && !plainHost(p.url) ? originOf(ownUrl(p)) : originOf(p.url);
// The preview keeps its liveness check after its chip is consumed. Only local loopback is reachable.
const probed = (p: SeatPreview) => p.running && !p.machine;
export const previewNeedsProbe = (items: SeatPreview[]) => items.some(probed);

export function createPreviewStore() {
  const projects = new Map<string, SeatPreview[]>();
  const listeners = new Set<() => void>();
  const misses = new Map<string, number>();
  const inFlight = new Set<string>();
  const output = new Map<string, string>();
  // Ports a terminal announced or the operator opened, which discovery takes at their word.
  const trusted = new Map<string, Set<number>>();
  const unseen = new Map<string, number>();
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
  const trust = (project: string, url: string) => {
    const address = new URL(url);
    if (address.protocol === "http:" && plainHost(url)) trusted.set(project, (trusted.get(project) ?? new Set<number>()).add(portOf(address)));
  };
  return {
    read,
    trust,
    trusted: (project: string) => [...trusted.get(project) ?? []],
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
      if (!machine) trust(project, url);
      const same = (p: SeatPreview) => (p.seat === seat && originOf(p.url) === origin)
        || (!machine && (p.seat === seat || p.port !== undefined) && servesUrl(p, url));
      const known = read(project).find(p => same(p) && p.running);
      if (known) {
        if (known.port !== undefined && !known.announced) publish(project, read(project).map(p => p === known ? { ...p, announced: true } : p));
        return;
      }
      output.delete(logKey(project, seat));
      misses.delete(project + "\n" + origin);
      publish(project, [...read(project).filter(p => !same(p)), { url, seat, label, tool, machine, started: Date.now(), note: "", running: true, offered: true, announced: true, returned: read(project).some(same) }]);
    },
    // #17679: what the processes say. A server already known keeps its entry, address and open page.
    found(project: string, scan: ServerScan) {
      const before = read(project);
      let items = before;
      for (const server of scan.servers) {
        unseen.delete(`${project}\n${server.port}\n${server.address}`);
        const same = (p: SeatPreview) => isServer(p, server);
        const label = server.seat === CHECKOUT_SEAT ? "main checkout" : server.seat;
        const running = items.find(p => p.running && same(p));
        if (!running) {
          items = [...items.filter(p => !same(p)), { ...server, label, started: Date.now(), note: "", running: true, offered: true, returned: items.some(same) }];
          misses.delete(`${project}\n${probeOrigin(items[items.length - 1])}`);
          continue;
        }
        // The proxy that named it went away; the server did not.
        let url = !plainHost(running.url) && plainHost(server.url) ? server.url : running.url;
        if (server.shared && plainHost(url)) {
          const literal = new URL(url);
          literal.hostname = literalHost(server.address);
          url = literal.href;
        }
        const settled = running.port === server.port && running.address === server.address && running.shared === server.shared && running.seat === server.seat && running.url === url
          && items.filter(same).length === 1;
        if (!settled) items = items.filter(p => p === running || !same(p))
          .map(p => p === running ? { ...p, url, seat: server.seat, label, port: server.port, address: server.address, shared: server.shared } : p);
      }
      // The port may now belong to another project, which a connect alone can't tell.
      items = items.map(p => {
        if (!p.running || p.port === undefined || scan.waiting.includes(p.port) || scan.servers.some(s => isServer(p, s))) return p;
        const key = `${project}\n${p.port}\n${p.address}`;
        const missed = (unseen.get(key) ?? 0) + 1;
        if (missed < PREVIEW_PROBE_MISSES) { unseen.set(key, missed); return p; }
        unseen.delete(key);
        return stopped(project, p);
      });
      if (items !== before && (items.length !== before.length || items.some((p, i) => p !== before[i]))) publish(project, items);
    },
    /** Finding servers by process was turned off: only what a terminal announced stays. */
    dropFound(project: string) {
      if (!read(project).some(p => p.port !== undefined)) return;
      publish(project, read(project).filter(p => p.port === undefined || p.announced).map(p => ({ ...p, port: undefined, address: undefined, shared: undefined })));
    },
    forget(project: string, preview: SeatPreview) {
      const key = previewKey(preview);
      publish(project, read(project).filter(p => p.running || previewKey(p) !== key));
    },
    // A server found by its process outlives the seat's pane; its own port says when it stops.
    end(project: string, seat: string) {
      const ends = (p: SeatPreview) => p.seat === seat && p.running && p.port === undefined;
      if (!read(project).some(ends)) return;
      publish(project, read(project).map(p => ends(p) ? stopped(project, p) : p));
    },
    opened(project: string, seat: string, url: string) {
      publish(project, read(project).map(p => p.seat === seat && p.url === url ? { ...p, offered: false } : p));
    },
    // One connect per origin per round, never two in flight for the same origin, whatever the seat count.
    async probe(project: string, alive: OriginAlive = previewOriginAlive) {
      const origins = [...new Set(read(project).filter(probed).map(probeOrigin))];
      await Promise.all(origins.map(async origin => {
        const key = `${project}\n${origin}`;
        if (inFlight.has(key)) return;
        inFlight.add(key);
        try {
          const address = new URL(origin);
          const answered = await alive(address.hostname, portOf(address)).catch(() => true);
          if (answered) { misses.delete(key); return; }
          const missed = (misses.get(key) ?? 0) + 1;
          if (missed < PREVIEW_PROBE_MISSES) { misses.set(key, missed); return; }
          misses.delete(key);
          publish(project, read(project).map(p => probed(p) && probeOrigin(p) === origin
            ? stopped(project, p) : p));
        } finally {
          inFlight.delete(key);
        }
      }));
    },
  };
}
export const previewStore = createPreviewStore();
export type PhonePreviewTarget = { seat: string; url: string; title: string; port?: number };
type SendPhoneTargets = (project: string, targets: PhonePreviewTarget[]) => Promise<void>;
export function connectPhonePreviews(store: PreviewStore, send: SendPhoneTargets = (project, targets) => invoke<void>("phone_preview_targets", { project, targets })) {
  return store.subscribe(() => {
    for (const project of store.projects()) {
      const targets = store.read(project).filter(p => p.running && !p.machine)
        .map(p => ({ seat: p.seat, url: p.url, title: `${p.label}: ${p.tool}`, port: p.port }));
      void send(project, targets).catch(error => console.error("Phone preview targets", error));
    }
  });
}
connectPhonePreviews(previewStore);
export type PreviewStore = ReturnType<typeof createPreviewStore>;
export const previewChipLabel = (p: SeatPreview): string => `Open ${new URL(p.url).host} in Browser`;
export const previewNote = (p: SeatPreview): string => p.port !== undefined && !p.announced
  ? `${p.tool} in ${p.label}${p.running ? "" : ", stopped"}` : `${p.tool}, started by ${p.label} ${ago(p.started)}${p.running ? "" : ", stopped"}`;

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
    const pattern = /\b(vite|next(?:\.js)?|astro|webpack|nuxt)\b|https?:\/\/(?:(?:[a-z0-9-]+\.)*localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1?\])(?::\d{1,5})?(?:\/[^\s\x1b<>"']*)?(?=\.?(?:[\s\x1b<>"'),;]|$))/gi;
    for (const match of text.matchAll(pattern)) {
      if (match[1]) { tool = match[1].toLowerCase(); continue; }
      // Wait for a delimiter: a chunk may stop halfway through the port or pathname.
      if (match.index + match[0].length === text.length) continue;
      const url = match[0].replace(/[),.;]+$/, "");
      if (!ANNOUNCED.test(text.slice(text.lastIndexOf("\n", match.index) + 1, match.index))) continue;
      try {
        const parsed = new URL(url);
        // A wildcard bind is an address to listen on, not one to open.
        if (parsed.hostname === "0.0.0.0" || parsed.hostname === "[::]") parsed.hostname = "localhost";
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

// #17679: an announced address is taken at its word and never fetched. Only Trantor's own hub is left out.
const announcesPage = (url: string) => invoke<boolean | null>("preview_own_address", { url }).then(own => own !== true, () => true);

// A snapshot or reattached PTY may replay an old launch line. Confirm before reviving a stopped server.
export async function confirmAnnouncement(project: string, seat: string, url: string, tool: string, current: () => boolean,
  store = previewStore) {
  if (store.read(project).some(p => p.seat === seat && p.running && servesUrl(p, url))) return;
  const address = new URL(url);
  const alive = await previewOriginAlive(address.hostname, portOf(address)).catch(() => false);
  if (alive && await announcesPage(url) && current()) store.detect(project, seat, seat, url, tool);
}

export function observePreviewOutput(project: string, seat: string, machine?: string, store = previewStore) {
  const decoder = new TextDecoder();
  const scan = previewScanner((url, tool) => {
    const previous = store.read(project).find(p => p.seat === seat && (originOf(p.url) === originOf(url) || servesUrl(p, url)));
    if (machine) store.detect(project, seat, seat, url, tool, machine);
    else if (!previous) void announcesPage(url).then(page => { if (page) store.detect(project, seat, seat, url, tool); });
    else if (!previous.running) void confirmAnnouncement(project, seat, url, tool, () => true, store);
  }, true);
  return (bytes: Uint8Array) => {
    const text = decoder.decode(bytes, { stream: true });
    scan(text);
    store.append(project, seat, text);
  };
}
