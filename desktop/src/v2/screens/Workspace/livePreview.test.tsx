// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { HubClient } from "../../../shared/api/client";
import { setOpenIntent } from "../../shell/openIntent";
import { resetOpenTabs } from "../Code/useTabs";
import { DEFAULT_PANES, WorkspacePanesContext } from "./panes";
import { EMPTY_BROWSER_STATE, BROWSER_STATE_EVENT, BROWSER_REVEAL_EVENT, type BrowserFailure, type BrowserState } from "./browserModel";
import { saveAutoPreview, saveFindServers } from "./chatColumnState";
import { createPreviewStore, observePreviewOutput, previewStore, type ServerScan } from "./previewStore";
import { WorkspaceScreen } from "./index";

// SAFETY: React's test-only flag enables act warnings for the fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let project: string;
let n = 0;
const first = "http://localhost:5174/pricing";
const second = "http://127.0.0.1:5175/";
const page = (url: string): BrowserState => ({ ...EMPTY_BROWSER_STATE, project, url, active_page: "one",
  pages: [{ id: "one", url, title: "Pricing", driver: null, loading: false }] });
const column = () => host.querySelector('aside[aria-label="Preview column"]');
const click = async (query: string) => {
  const target = host.querySelector<HTMLButtonElement>(query);
  expect(target, query).toBeTruthy();
  await act(async () => target?.click());
};
const detect = (seat: string, url: string) => act(async () => previewStore.detect(project, seat, seat, url, "vite"));
const navigate = vi.fn();
const opened = vi.fn();
const front = "http://localhost:5174/";
const offers = () => [...host.querySelectorAll('[aria-label="Local servers"] button')].map(b => b.textContent);
const take = () => click('[aria-label="Local servers"] button');
const announcements = vi.fn();
const visible = vi.fn();
let openPage: (url: string, error?: BrowserFailure) => Promise<void>;
const servers = vi.fn<() => ServerScan | null>();
const stoppedPages = vi.fn();
const peers = () => ["codex-18", "kimi-14"].map(name => ({ session: name + ":" + project, project, online: true, kind: "agent", llm: name }));
const client = new HubClient("http://hub.test", async ({ path }) => ({ status: 200,
  body: JSON.stringify(path.startsWith("/peers") ? { peers: peers() } : { tasks: [], holds: [], messages: [], entries: [] }) }));
beforeEach(() => {
  project = "preview-" + ++n;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  navigate.mockClear();
  opened.mockClear();
  visible.mockClear();
  servers.mockReset().mockReturnValue(null);
  stoppedPages.mockReset().mockReturnValue(true);
  announcements.mockReset().mockReturnValue([]);
  const mem = new Map<string, string>([["trantor.browser.defaultMode", "column"]]);
  vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v), removeItem: (k: string) => mem.delete(k) });
  let current: BrowserState = { ...EMPTY_BROWSER_STATE, project };
  openPage = async (url, error) => { current = page(url); if (error) current.pages[0].error = error; };
  mockIPC(async (command, args) => {
    if (command === "browser_state") return current;
    if (command === "browser_set_visible") visible(args);
    if (command === "browser_open_found") {
      if (current.pages.length) return false;
      // SAFETY: this native command has a URL argument.
      const { url } = args as { url: string };
      opened(url);
      current = page(url);
      await emit(BROWSER_STATE_EVENT, current);
      return true;
    }
    if (command === "browser_new_page" || command === "browser_navigate") {
      // SAFETY: these two native commands have a URL argument in this fixture.
      const { url } = args as { url: string };
      navigate(url);
      current = page(url);
      await emit(BROWSER_STATE_EVENT, current);
    }
    if (command === "preview_announcements") return announcements(args);
    if (command === "preview_servers") return servers();
    if (command === "browser_server_stopped") return stoppedPages(args);
    if (command === "herdr_seats") return "[]";
    if (command === "preview_origin_alive") return true;
    if (command === "read_file") return JSON.stringify({ text: "hello", truncated: false, bytes: 5 });
    return null;
  }, { shouldMockEvents: true });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOpenTabs();
});
const mount = async () => {
  const panes = { ...DEFAULT_PANES, TerminalPane: () => <div />, FileEditor: () => <div /> };
  await act(async () => root.render(<WorkspacePanesContext.Provider value={panes}>
    <WorkspaceScreen project={project} client={client} onNavigate={() => {}} />
  </WorkspacePanesContext.Provider>));
};
it("leaves the center to the session until a project link reveals the right browser", async () => {
  await mount();
  expect(column()).toBeNull();
  expect(host.querySelector('[aria-label="Seat views"]')?.textContent).not.toContain("Browser");
  await act(async () => emit(BROWSER_REVEAL_EVENT, { project: "elsewhere" }));
  expect(column()).toBeNull();
  await act(async () => emit(BROWSER_REVEAL_EVENT, { project }));
  expect(column()?.querySelector('[data-side-preview]')).toBeTruthy();
});
it("opens the first server's front page, offers the next one, and follows seat tabs in one column", async () => {
  await mount();
  await detect("codex-18", first);
  expect(opened).toHaveBeenCalledExactlyOnceWith(front);
  expect(column()?.textContent).toContain("5174");
  await detect("kimi-14", second);
  expect(opened).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
  expect(offers()).toEqual(["Open 127.0.0.1:5175 in Browser"]);
  await take();
  expect(navigate).toHaveBeenLastCalledWith(second);
  expect(offers()).toEqual([]);
  await click('[aria-label="Seats"] [aria-label^="codex-18"]');
  expect(navigate).toHaveBeenLastCalledWith(first);
  expect(host.querySelectorAll('[data-testid="browser-region"]')).toHaveLength(1);
});
it("continues probing after open and records a stopped server after two misses", async () => {
  const store = createPreviewStore();
  store.detect(project, "codex-18", "codex-18", first, "vite");
  store.opened(project, "codex-18", first);
  await store.probe(project, async () => false);
  expect(store.read(project)[0].running).toBe(true);
  await store.probe(project, async () => false);
  expect(store.read(project)[0]?.running).toBe(false);
});

it("honors opt-out, follows a badge on demand and keeps the last preview on a seat with no server", async () => {
  saveAutoPreview(false);
  await mount();
  await detect("codex-18", first);
  expect(navigate).not.toHaveBeenCalled();
  await click('[aria-label="Preview codex-18"]');
  expect(navigate).toHaveBeenCalledWith(first);
  await click('[aria-label="Seats"] [aria-label^="kimi-14"]');
  expect(navigate).toHaveBeenCalledTimes(1);
  await detect("orchestrator", second);
  const menu = host.querySelector<HTMLSelectElement>('select[aria-label="Running previews"]');
  expect(menu?.textContent).toContain("main checkout :5175");
  await act(async () => {
    if (!menu) return;
    menu.value = "1";
    menu.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(navigate).toHaveBeenLastCalledWith(second);
  await click('[aria-label="More"]');
  expect(column()?.textContent).toContain("Design Mode");
});
it("checks a background seat's loopback announcement without selecting it", async () => {
  announcements.mockImplementation(({ seat }) => seat === "kimi-14" ? [second, "https://example.com"] : []);
  await mount();
  expect(opened).toHaveBeenCalledExactlyOnceWith(second);
  expect(column()?.textContent).toContain("kimi-14");
});

it("folds on file open, peeks beside the editor, restores only on last close without another navigation", async () => {
  await mount();
  await detect("codex-18", first);
  const open = (path: string) => act(async () => { setOpenIntent(project, { kind: "file", path }); });
  await open("a.ts");
  expect(column()).toBeNull();
  expect(host.querySelector('[aria-label="Session column"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="browser-region"]')).toBeNull();
  await click('[aria-label="Browser"]');
  expect(host.querySelector('[aria-label="Preview peek"] [data-side-preview]')).toBeTruthy();
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(host.querySelector('[aria-label="Preview peek"]')).toBeNull();
  await open("b.ts");
  await click('[aria-label="Close b.ts"]');
  expect(column()).toBeNull();
  await click('[aria-label="Close a.ts"]');
  expect(column()?.textContent).toContain("5174");
  expect(opened).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
  expect(previewStore.read(project)[0].running).toBe(true);
});

async function stopServer() {
  await act(async () => {
    await previewStore.probe(project, async () => false);
    await previewStore.probe(project, async () => false);
  });
}

it("replaces a dead page with its log and sends Restart only to the owner, then accepts a fresh launch", async () => {
  const send = vi.spyOn(client, "send").mockResolvedValue({ ok: true, id: 1 });
  await mount();
  const scan = observePreviewOutput(project, "codex-18");
  const announce = () => act(async () => { scan(new TextEncoder().encode("VITE ready\nLocal: " + first + "\n")); });
  await announce();
  expect(visible).toHaveBeenLastCalledWith({ project, visible: true });
  scan(new TextEncoder().encode("Compile failed\nVite exited with code 7\n"));
  await stopServer();
  expect(visible).toHaveBeenLastCalledWith({ project, visible: false });
  expect(column()?.querySelector('[aria-label="The page"]')).toBeNull();
  expect(column()?.textContent).toContain("Server stopped");
  expect(column()?.textContent).toContain("codex-18 :5174");
  expect(column()?.textContent).toContain("The server at localhost:5174 was stopped. It exited with code 7.");
  await click('[aria-label="Server stopped"] [aria-expanded="false"]');
  expect(column()?.querySelector('[aria-label="Preview log"]')?.textContent).toContain("Compile failed");
  expect(send).not.toHaveBeenCalled();
  await click('[aria-label="Server stopped"] [data-variant="primary"]');
  expect(send).toHaveBeenCalledExactlyOnceWith("codex-18:" + project, expect.stringContaining("port 5174"), project);
  expect(column()?.textContent).toContain("Restart requested");
  await announce();
  expect(column()?.textContent).not.toContain("Server stopped");
  expect(visible).toHaveBeenLastCalledWith({ project, visible: true });
  // It came back: the page stays as it was, with an offer to open it again.
  expect(opened).toHaveBeenCalledTimes(1);
  expect(navigate).not.toHaveBeenCalled();
  expect(offers()).toEqual(["Open localhost:5174 in Browser"]);
});

it("says plainly that the server stopped when no exit code is known and refuses restart after the seat moves", async () => {
  const send = vi.spyOn(client, "send").mockResolvedValue({ ok: true, id: 1 });
  await mount();
  await detect("codex-18", first);
  previewStore.append(project, "codex-18", "git exited with code 1");
  await stopServer();
  expect(column()?.textContent).toContain("The server at localhost:5174 was stopped.");
  expect(column()?.textContent).not.toMatch(/exit code|exited/);
  vi.spyOn(client, "peers").mockResolvedValue(peers().map(p => ({ ...p, machine: "moved" })));
  await click('[aria-label="Server stopped"] [data-variant="primary"]');
  expect(send).not.toHaveBeenCalled();
  expect(column()?.textContent).toContain("Could not send");
});

it("keeps an unrelated link visible if a seat server dies", async () => {
  await mount();
  await detect("codex-18", first);
  await act(async () => emit(BROWSER_STATE_EVENT, page("https://example.com")));
  await stopServer();
  expect(column()?.textContent).not.toContain("Server stopped");
  expect(visible).toHaveBeenLastCalledWith({ project, visible: true });
});

it("pauses background reads while hidden or folded and resumes when the preview can show", async () => {
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  await mount();
  expect(announcements).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(announcements).toHaveBeenCalledTimes(2);
  await detect("codex-18", first);
  await act(async () => { setOpenIntent(project, { kind: "file", path: "fold.ts" }); });
  announcements.mockClear();
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(announcements).not.toHaveBeenCalled();
  await click('[aria-label="Close fold.ts"]');
  expect(announcements).toHaveBeenCalledTimes(2);
});

it("restores a narrow preview drawer after a file closes and hides it when the last page closes", async () => {
  vi.stubGlobal("innerWidth", 680);
  await mount();
  await detect("codex-18", first);
  const drawer = () => host.querySelector('[aria-label="Preview drawer"]');
  expect(drawer()).toBeTruthy();
  await act(async () => { setOpenIntent(project, { kind: "file", path: "fold.ts" }); });
  expect(drawer()).toBeNull();
  await click('[aria-label="Close fold.ts"]');
  expect(drawer()).toBeTruthy();
  await act(async () => emit(BROWSER_STATE_EVENT, { ...EMPTY_BROWSER_STATE, project }));
  expect(drawer()).toBeNull();
  expect(host.querySelector('[aria-label="Preview rail"]')).toBeNull();
});

const local = { seat: "orchestrator", port: 4088, url: "http://localhost:4088/", tool: "dev server", address: "127.0.0.1", shared: false };

it("#17679: shows a background server no terminal printed", async () => {
  servers.mockReturnValue({ servers: [local], waiting: [] });
  await mount();
  expect(opened).toHaveBeenCalledExactlyOnceWith(local.url);
  expect(column()?.textContent).toContain("main checkout:4088");
});

it("#17679: a new server never navigates, replaces or reveals over a page that exists", async () => {
  await openPage("https://example.com/");
  await mount();
  await click('[aria-label="Browser"]');
  const wasOpen = !!column();
  servers.mockReturnValue({ servers: [local], waiting: [] });
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await detect("codex-18", first);
  expect(opened).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(!!column()).toBe(wasOpen);
  expect(offers()).toEqual(["Open localhost:4088 in Browser", "Open localhost:5174 in Browser"]);
  // Leaving the project and coming back changes nothing.
  await act(async () => root.unmount());
  root = createRoot(host);
  await mount();
  expect(opened).not.toHaveBeenCalled();
  expect(navigate).not.toHaveBeenCalled();
  expect(offers()).toHaveLength(2);
});

it("#17679: an https server waits for a click", async () => {
  await mount();
  await detect("codex-18", "https://localhost:3443/");
  expect(opened).not.toHaveBeenCalled();
  await take();
  expect(navigate).toHaveBeenCalledExactlyOnceWith("https://localhost:3443/");
});

it("#17679: the setting stops the search and drops what only the search knew", async () => {
  servers.mockReturnValue({ servers: [local], waiting: [] });
  await mount();
  expect(previewStore.read(project)).toHaveLength(1);
  servers.mockClear();
  await act(async () => saveFindServers(false));
  expect(previewStore.read(project)).toEqual([]);
  announcements.mockImplementation(({ seat }) => seat === "codex-18" ? [first] : []);
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(servers).not.toHaveBeenCalled();
  expect(previewStore.read(project).map(p => p.url)).toEqual([first]);
});

it("#17675: a stopped server's untouched page closes without a word", async () => {
  await mount();
  await detect("codex-18", first);
  stoppedPages.mockReturnValue(false);
  await stopServer();
  expect(stoppedPages).toHaveBeenCalledExactlyOnceWith({ project, urls: [first] });
  expect(host.textContent).not.toContain("Server stopped");
  expect(previewStore.read(project)).toEqual([]);
});

it("#17675: a restored page of a dead server says so in place of an error, and can be tried again", async () => {
  localStorage.setItem(`trantor.v2.workspace.previewOpen.${project}`, "true");
  await openPage(first, { url: first, reason: "The server at localhost:5174 was stopped.", stopped: true });
  await mount();
  expect(host.querySelector('[aria-label="Server stopped"]')?.textContent).toContain("The server at localhost:5174 was stopped.");
  expect(host.textContent).not.toContain("Can't find");
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent === "Try again")?.click());
  expect(navigate).toHaveBeenLastCalledWith(first);
});
