// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { ChatLinks } from "../../chat/LinkContext";
import { LinkAnchor } from "../../chat/Linked";
import { Markdown } from "../../chat/Markdown";
import type { OpenLinkDeps } from "../../shell/openLink";
import { openInBrowserTab } from "../../shell/openInBrowserTab";
import { EMPTY_BROWSER_STATE } from "./browserModel";
import { previewScanner, createPreviewStore, previewChipLabel, previewNote, previewStore, PREVIEW_PROBE_MS } from "./previewStore";
import { previewTerminalDeps } from "./PreviewTerminal";
import { Tabs } from "../../ui/Tabs";
import { usePreviews } from "./usePreviews";
import { PreviewChip } from "./PreviewChip";
import { makeTerminalDouble } from "../../../features/workspace/terminalDouble";

// SAFETY: React uses this flag only to enable act diagnostics in the DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); });

describe("B4 chat links", () => {
  it("routes plain markdown and autolinks into the project browser, Cmd-click externally, paths into the Workspace", async () => {
    const calls: string[] = [];
    const deps: OpenLinkDeps = {
      navigate: screen => { calls.push(screen); }, openUrl: url => { calls.push(`external:${url}`); },
      revealExternalPath: () => {}, setIntent: () => {}, openCard: () => {},
      resolvePath: async () => ({ path: "src/a.ts", dir: false, inside: true }),
    };
    await act(async () => root.render(<ChatLinks project="b4" navigate={deps.navigate} deps={deps}
      browserOpen={async (project, url) => { calls.push(`${project}:${url}`); }}>
      <Markdown text="[preview](http://localhost:5173/) https://example.com" />
      <LinkAnchor link={{ kind: "path", href: "src/a.ts", label: "file", pending: false }} />
    </ChatLinks>));
    const anchors = host.querySelectorAll("a");
    await act(async () => { anchors[0].click(); anchors[1].click(); });
    await act(async () => { anchors[0].dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true })); });
    await act(async () => { anchors[2].click(); });
    expect(calls).toEqual(["b4:http://localhost:5173/", "b4:https://example.com", "external:http://localhost:5173/", "workspace"]);
  });

  it("creates the first page, navigates an existing page, and reveals only after the command succeeds", async () => {
    const calls: Array<{ command: string; args: unknown }> = [];
    let hasPage = false;
    mockIPC((command, args) => {
      if (command === "browser_state") return { ...EMPTY_BROWSER_STATE, pages: hasPage ? [{ id: "one" }] : [] };
      calls.push({ command, args });
    });
    await openInBrowserTab("p", "http://localhost:5173/");
    expect(calls.map(c => c.command)).toEqual(["browser_new_page", "plugin:event|emit"]);
    expect(calls[0].args).toEqual({ project: "p", url: "http://localhost:5173/" });
    expect(calls[1].args).toEqual({ event: "browser://reveal", payload: { project: "p" } });
    calls.length = 0;
    hasPage = true;
    await openInBrowserTab("p", "https://example.com");
    expect(calls.map(c => c.command)).toEqual(["browser_navigate", "plugin:event|emit"]);
    calls.length = 0;
    await openInBrowserTab("p", "javascript:alert(1)");
    expect(calls).toEqual([]);
    mockIPC(command => {
      if (command === "browser_state") return EMPTY_BROWSER_STATE;
      calls.push({ command, args: null });
      throw new Error("browser unavailable");
    });
    await expect(openInBrowserTab("p", "https://example.com")).rejects.toThrow("browser unavailable");
    expect(calls.map(c => c.command)).toEqual(["browser_new_page"]);
  });
});

describe("B4 terminal previews", () => {
  it("detects coloured, split localhost/loopback lines once per URL and ignores non-local addresses and invalid ports", () => {
    const found: string[] = [];
    const scan = previewScanner((url, tool) => found.push(`${tool}:${url}`));
    scan("VITE v6 ready in 412ms\n  ➜ Local: \x1b[34mhttp://local");
    scan("host:51");
    expect(found).toEqual([]);
    scan("73/\x1b[0m\nready on http://127.0.0.1:3000\n");
    scan("Local: http://localhost:5173/\nhttp://example.com:4000\nhttp://localhost:99999/\n");
    expect(found).toEqual(["vite:http://localhost:5173/", "vite:http://127.0.0.1:3000/"]);
  });

  it("#17679: announces every loopback form, rewrites wildcard binds and keeps other hosts out", () => {
    const found: string[] = [];
    const scan = previewScanner(url => found.push(url));
    scan("Serving HTTP on 0.0.0.0 port 8000 (http://0.0.0.0:8000/) ...\nServing HTTP on :: port 8001 (http://[::]:8001/) ...\n");
    scan("ready on http://my-shop.localhost:1355\nLocal: https://localhost\nLocal: http://[::1]:4321/\nServer running at http://localhost:3000.\n");
    scan("Local: http://localhost.example.com:80/\nLocal: http://evil-localhost:80/\nready on http://192.168.1.4:3000/\n");
    expect(found).toEqual(["http://localhost:8000/", "http://localhost:8001/", "http://my-shop.localhost:1355/", "https://localhost/",
      "http://[::1]:4321/", "http://localhost:3000/"]);
  });

  it("#14687: loopback URLs a seat merely mentions are not previews; one chip per server, named for it", () => {
    const store = createPreviewStore();
    const scan = previewScanner((url, tool) => store.detect("p", "glm-5", "glm-5", url, tool));
    scan("$ curl -s http://100.64.0.10:4477/health\n$ curl -s http://localhost:4477/api/board?card=1\n");
    scan("GET http://127.0.0.1:8889/v1/models 200\nfetch failed: http://localhost:54321/rest/v1/\n");
    expect(store.read("p")).toEqual([]);
    scan("VITE v6 ready\n  Local: http://localhost:5173/\nready on http://localhost:5173/app\n");
    expect(store.read("p").map(previewChipLabel)).toEqual(["Open localhost:5173 in Browser"]);
  });

  it("passes original bytes through, isolates projects and seats, and stops on surface disappearance rather than detach", async () => {
    const store = createPreviewStore();
    const terminal = makeTerminalDouble();
    let present = true;
    const deps = previewTerminalDeps("p", "codex-8", { ...terminal.deps,
      surfaceFor: async () => ({ surface: present ? "pane" : null, machine: null }),
    }, store);
    const received: number[] = [];
    await deps.termAttach("pane", bytes => { received.push(...new Uint8Array(bytes instanceof ArrayBuffer ? bytes : Array.from(bytes))); }, { cols: 132, rows: 37 });
    expect(terminal.attachSizes).toEqual([{ cols: 132, rows: 37 }]);
    const bytes = new TextEncoder().encode("VITE\nLocal: http://localhost:5173/\n");
    terminal.emitBytes(bytes);
    expect(received).toEqual(Array.from(bytes));
    await vi.waitFor(() => expect(store.read("p")).toHaveLength(1));
    expect(previewNote(store.read("p")[0])).toContain("vite, started by codex-8");
    expect(store.read("other")).toEqual([]);
    store.detect("p", "glm-5", "glm-5", "http://localhost:3000/", "next");
    await deps.termDetach(42);
    expect(store.read("p").every(p => p.running)).toBe(true);
    present = false;
    await deps.surfaceFor("p", "codex-8");
    expect(store.read("p").map(p => p.running)).toEqual([false, true]);
    expect(previewNote(store.read("p")[0])).toContain("stopped");
    terminal.emitBytes(bytes);
    expect(store.read("p")).toHaveLength(2);
  });

  it("offers a chip once, retaining the preview after opening and deduping terminal replays", async () => {
    const project = "b4-chip";
    const url = "http://localhost:6789/";
    previewStore.detect(project, "seat", "seat", url, "vite");
    const calls: string[] = [];
    function Offers() {
      const previews = usePreviews(project);
      return <Tabs label="Seats" pane="var(--v2-bg)" activeId="seat" onSelect={() => {}} stacked tabs={[{
        id: "seat", label: "seat", beside: previews.filter(p => p.offered).map(p => <PreviewChip key={p.url} project={project} preview={p}
          open={async (projectName, u) => { calls.push(`${projectName}:${u}`); }} />),
      }]} />;
    }
    await act(async () => root.render(<Offers />));
    const chip = [...host.querySelectorAll("button")].find(b => b.textContent === "Open localhost:6789 in Browser");
    expect(chip).toBeDefined();
    expect(chip?.closest("[role=tab]")).toBeNull();
    await act(async () => chip?.click());
    expect(host.textContent).not.toContain("in Browser");
    expect(calls).toEqual([`${project}:${url}`]);
    previewStore.detect(project, "seat", "seat", url, "vite");
    expect(previewStore.read(project)).toHaveLength(1);
    expect(previewStore.read(project)[0]).toMatchObject({ running: true, offered: false });
  });

  it("#14755: a chip retires within a few seconds after its server exits, probing one origin at a time", async () => {
    vi.useFakeTimers();
    try {
      const project = "b4-probe";
      let listening = true;
      const probes: unknown[] = [];
      mockIPC((command, args) => {
        if (command === "preview_origin_alive") { probes.push(args); return listening; }
        if (command === "herdr_seats") return ["claude-3", "glm-5"].map(agent => ({ project, agent, kind: "seat", surface: "pane" }));
      });
      function Offers() {
        const previews = usePreviews(project);
        return <>{previews.filter(p => p.offered).map(p => <PreviewChip key={p.url} project={project} preview={p} open={async () => {}} />)}</>;
      }
      await act(async () => root.render(<Offers />));
      await act(async () => { await vi.advanceTimersByTimeAsync(PREVIEW_PROBE_MS * 3); });
      expect(probes).toEqual([]);
      // Start: the server announces itself on two paths of one origin, and a remote seat's chip is never probed.
      await act(async () => {
        previewStore.detect(project, "claude-3", "claude-3", "http://127.0.0.1:4477/", "dev server");
        previewStore.detect(project, "glm-5", "glm-5", "http://127.0.0.1:4477/health", "dev server");
        previewStore.detect(project, "kimi-9", "kimi-9", "http://localhost:3000/", "next", "remotehost");
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(PREVIEW_PROBE_MS * 2); });
      expect(probes).toEqual([{ host: "127.0.0.1", port: 4477 }, { host: "127.0.0.1", port: 4477 }]);
      expect([...host.querySelectorAll("button")].map(b => b.textContent))
        .toEqual(["Open 127.0.0.1:4477 in Browser", "Open 127.0.0.1:4477 in Browser", "Open localhost:3000 in Browser"]);
      // Exit: one missed probe is a restart, two retire both chips on that origin.
      listening = false;
      await act(async () => { await vi.advanceTimersByTimeAsync(PREVIEW_PROBE_MS); });
      expect(host.textContent).toContain("127.0.0.1:4477");
      await act(async () => { await vi.advanceTimersByTimeAsync(PREVIEW_PROBE_MS); });
      expect([...host.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Open localhost:3000 in Browser"]);
      expect(probes).toHaveLength(4);
      // Nothing local left on screen: probing stops.
      await act(async () => { await vi.advanceTimersByTimeAsync(PREVIEW_PROBE_MS * 3); });
      expect(probes).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });
});
