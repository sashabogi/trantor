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
import { EMPTY_BROWSER_STATE, BROWSER_STATE_EVENT, type BrowserState, type BrowserDevice } from "./browserModel";
import { previewStore } from "./previewStore";
import { togglePanel } from "../../shell/panelSlots";
import { WorkspaceScreen } from "./index";

// SAFETY: React's test-only flag enables act warnings for the fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let project: string;
let n = 0;
const first = "http://localhost:5174/pricing";

const page = (url: string) => ({ ...EMPTY_BROWSER_STATE, project, url, active_page: "one",
  pages: [{ id: "one", url, title: "Pricing", driver: null, loading: false }] });

const click = async (query: string) => {
  const target = host.querySelector<HTMLButtonElement>(query);
  expect(target, query).toBeTruthy();
  await act(async () => target?.click());
};
const detect = (seat: string, url: string) => act(async () => previewStore.detect(project, seat, seat, url, "vite"));
const navigate = vi.fn();
const announcements = vi.fn();
const visible = vi.fn();
const design = vi.fn();
let current: BrowserState;
let finishOpen: (() => void) | undefined;
let holdOpen = false;
const peers = () => ["codex-18", "kimi-14"].map(name => ({ session: name + ":" + project, project, online: true, kind: "agent", llm: name }));
const client = new HubClient("http://hub.test", async ({ path }) => ({ status: 200,
  body: JSON.stringify(path.startsWith("/peers") ? { peers: peers() } : { tasks: [], holds: [], messages: [], entries: [] }) }));
beforeEach(() => {
  project = "preview-" + ++n;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  navigate.mockClear();
  visible.mockClear();
  design.mockClear();
  holdOpen = false;
  finishOpen = undefined;
  announcements.mockReset().mockReturnValue([]);
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v), removeItem: (k: string) => mem.delete(k) });
  current = { ...EMPTY_BROWSER_STATE, project };
  mockIPC(async (command, args) => {
    if (command === "browser_state") return current;
    if (command === "browser_open") {
      if (holdOpen) await new Promise<void>(resolve => { finishOpen = resolve; });
      if (current.pages.some(p => p.restored)) {
        // Opening the slot loads the page on show, and the core says so with an event.
        current = { ...current, pages: current.pages.map(p => (p.id === current.active_page ? { ...p, restored: false } : p)) };
        await emit(BROWSER_STATE_EVENT, current);
      }
      return current;
    }
    if (command === "browser_emulate") {
      // SAFETY: this command's validated device payload is mirrored by the native-state fixture.
      const { device } = args as { device: BrowserDevice | null };
      current = { ...current, emulation: device };
      await emit(BROWSER_STATE_EVENT, current);
    }
    if (command === "browser_design_mode") design(args);
    if (command === "browser_set_visible") visible(args);
    if (command === "browser_new_page" || command === "browser_navigate" || command === "browser_open_found") {
      // SAFETY: these two native commands have a URL argument in this fixture.
      const { url } = args as { url: string };
      navigate(url);
      current = page(url);
      await emit(BROWSER_STATE_EVENT, current);
      return true;
    }
    if (command === "preview_announcements") return announcements(args);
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
it("opens a labelled browser, focuses Cmd-L, restores columns and retains the loaded page", async () => {
  localStorage.setItem("trantor.browser.defaultMode", "wide");
  await mount();
  const files = host.querySelector('[aria-label="Source control"]');
  expect(files).toBeTruthy();
  const before = files?.getAttribute("style");
  expect(host.querySelector('[aria-label="Browser"]')).toBeTruthy();
  await click('[aria-label="Browser"]');
  expect(host.querySelector('[data-browser-mode="wide"]')).toBeTruthy();
  expect(host.querySelector('[data-browser-chat] [aria-label="Browser"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="Source control"]')).toBeNull();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Address");
  await detect("codex-18", first);
  expect(navigate).toHaveBeenCalledExactlyOnceWith(new URL("/", first).href);
  await click('[aria-label="Browser"]');
  expect(host.querySelector('[data-browser-chat]')).toBeNull();
  expect(host.querySelector('[aria-label="Source control"]')?.getAttribute("style")).toBe(before);
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "l", metaKey: true, bubbles: true })));
  expect(host.querySelector('[data-browser-chat]')).toBeTruthy();
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Address");
  expect(navigate).toHaveBeenCalledTimes(1);
  expect(host.querySelectorAll('[data-testid="browser-region"]')).toHaveLength(1);
});
it("switches wide and column modes without another navigation", async () => {
  await mount(); await detect("codex-18", first);
  await click('[aria-label="Side browser"]');
  expect(host.querySelector('[data-browser-chat]')).toBeNull();
  expect(host.querySelector('[aria-label="Preview column"]')).toBeTruthy();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "l", metaKey: true })));
  expect(host.querySelector('[data-browser-chat]')).toBeNull();
  await click('[aria-label="Wide browser"]');
  expect(host.querySelector('[data-browser-chat]')).toBeTruthy();
  expect(navigate).toHaveBeenCalledTimes(1);
});
it("restores an open document after wide browsing", async () => {
  localStorage.setItem("trantor.browser.defaultMode", "wide");
  await mount();
  await act(async () => setOpenIntent(project, {kind: "file", path: "a.ts"}));
  expect(host.querySelector('[data-slot="documents"]')?.className).not.toBe("hidden");
  await click('[aria-label="Browser"]');
  expect(host.querySelector('[data-slot="documents"]')?.className).toBe("hidden");
  await click('[aria-label="Browser"]');
  expect(host.querySelector('[data-slot="documents"]')?.className).not.toBe("hidden");
});
it("honors the default column preference", async () => {
  localStorage.setItem("trantor.browser.defaultMode", "column");
  await mount(); await click('[aria-label="Browser"]');
  expect(host.querySelector('[data-browser-chat]')).toBeNull();
  expect(host.querySelector('[aria-label="Preview column"]')).toBeTruthy();
});
it("accepts Cmd-L from the native page only for this project", async () => {
  await mount();
  await act(async () => emit("browser://focus-address", { project: "elsewhere" }));
  expect(host.querySelector('[data-browser-chat]')).toBeNull();
  await act(async () => emit("browser://focus-address", { project }));
  expect(document.activeElement?.getAttribute("aria-label")).toBe("Address");
});
it("keeps the hidden session preference when wide browsing over a narrow document", async () => {
  localStorage.setItem("trantor.browser.defaultMode", "wide");
  vi.stubGlobal("innerWidth", 700);
  localStorage.setItem("trantor.v2.workspace.chatOpen", "false");
  await mount();
  await act(async () => setOpenIntent(project, {kind: "file", path: "a.ts"}));
  const before = localStorage.getItem("trantor.v2.workspace.chatOpen");
  expect(host.querySelector('[aria-label="Browser"]')).toBeTruthy();
  await click('[aria-label="Browser"]');
  await click('[aria-label="Browser"]');
  expect(localStorage.getItem("trantor.v2.workspace.chatOpen")).toBe(before);
});

const restoreDesignBrowser = () => {
  localStorage.setItem(`trantor.browser.design.${project}`, JSON.stringify({ enabled: true, recipient: "" }));
  current = { ...page(first), pages: [
    { id: "one", url: first, title: "Pricing", driver: null, loading: false, restored: true },
    { id: "two", url: "https://example.com/", title: "Example", driver: null, loading: false, restored: true },
  ] };
};
it("opens a browser with persisted Design Mode without a growing band above the tabs", async () => {
  localStorage.setItem("trantor.browser.defaultMode", "wide");
  await mount(); restoreDesignBrowser();
  await click('[aria-label="Browser"]');
  const region = host.querySelector('[data-testid="browser-region"]')!;
  const tabs = host.querySelector('[role="tablist"][aria-label="Pages"]')!;
  const column = region.parentElement!;
  expect(tabs.parentElement).toBe(column);
  const rows = [...column.children];
  const preceding = rows.slice(0, rows.indexOf(tabs));
  expect(preceding.length).toBeGreaterThan(0);
  for (const row of preceding) {
    expect(row.classList.contains("flex-1")).toBe(false);
    expect(row.classList.contains("shrink-0")).toBe(true);
  }
  const address = host.querySelector('[aria-label="Address"]')!;
  expect(tabs.nextElementSibling?.contains(address)).toBe(true);
  expect(tabs.nextElementSibling?.nextElementSibling?.textContent).toContain("Hover an element");
  expect(tabs.nextElementSibling?.nextElementSibling?.nextElementSibling).toBe(region);
  expect([...column.querySelectorAll("button")].find(button => button.textContent === "Design Mode")?.getAttribute("aria-pressed")).toBe("true");
});
it("waits for the browser slot to open before starting persisted Design Mode or showing the page", async () => {
  await mount(); restoreDesignBrowser(); holdOpen = true;
  await click('[aria-label="Browser"]');
  expect(finishOpen).toBeDefined();
  expect(design).not.toHaveBeenCalledWith(expect.objectContaining({ action: "start" }));
  expect(visible).not.toHaveBeenCalledWith(expect.objectContaining({ visible: true }));
  await act(async () => finishOpen?.());
  expect(design).toHaveBeenCalledWith({ project, page: "one", action: "start" });
  expect(visible).toHaveBeenCalledWith({ project, visible: true });
});
it.each(["wide", "side"])("hides the native page on Close and restores it in %s", async placement => {
  localStorage.setItem("trantor.browser.defaultMode", placement === "wide" ? "wide" : "column");
  await mount();
  current = page(first);
  await click('[aria-label="Browser"]');
  if (placement === "side") await click('[aria-label="Side browser"]');
  expect(visible).toHaveBeenLastCalledWith({ project, visible: true });
  visible.mockClear();
  const region = host.querySelector('[data-testid="browser-region"]');
  let attachedAtHide = false;
  visible.mockImplementationOnce(() => { attachedAtHide = !!region?.isConnected; });
  await click('[aria-label="Close browser"]');
  expect(visible).toHaveBeenCalledExactlyOnceWith({ project, visible: false });
  expect(attachedAtHide).toBe(true);
  expect(host.querySelector('[data-browser-mode="closed"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="Preview rail"]')).toBeNull();
  expect(host.querySelector('[data-testid="browser-region"]')).toBeNull();
  visible.mockClear();
  if (placement === "side") await click('[aria-label="Browser"]');
  else await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "l", metaKey: true })));
  expect(host.querySelector(`[data-browser-mode="${placement}"]`)).toBeTruthy();
  expect(host.querySelectorAll('[data-testid="browser-region"]')).toHaveLength(1);
  expect(visible).toHaveBeenLastCalledWith({ project, visible: true });
  expect(navigate).not.toHaveBeenCalled();
});

it("uses the top-bar toggle to close and restore the last placement", async () => {
  await mount(); await click('[aria-label="Browser"]');
  await click('[aria-label="Side browser"]');
  await act(async () => { togglePanel("right"); });
  expect(host.querySelector('[data-browser-mode="closed"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="Preview rail"]')).toBeNull();
  await act(async () => { togglePanel("right"); });
  expect(host.querySelector('[data-browser-mode="side"]')).toBeTruthy();
  expect(host.querySelector('[aria-label="Preview column"]')).toBeTruthy();
});

it("resizes the side column for a phone, lets its drag handle override, and restores Desktop width", async () => {
  vi.stubGlobal("innerWidth", 1800);
  localStorage.setItem("trantor.browser.defaultMode", "column");
  localStorage.setItem(`trantor.v2.layout.v1.orchestrator.${project}.preview`, "620");
  await mount(); await click('[aria-label="Browser"]');
  const width = () => host.querySelector<HTMLElement>('[aria-label="Preview column"]')?.style.width;
  expect(width()).toBe("620px");
  await click('[aria-label="Phone"]'); await click('[role="menuitemradio"][aria-label="iPhone SE"]');
  expect(width()).toBe("391px");
  const grip = host.querySelector('[aria-label="Resize preview"]')!;
  await act(async () => grip.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(width()).toBe("407px");
  await click('[aria-label="Close browser"]'); await click('[aria-label="Browser"]');
  expect(width()).toBe("407px");
  await click('[aria-label="Desktop"]');
  expect(width()).toBe("620px");
});
it("closes a narrow side drawer with Escape without leaving a rail", async () => {
  vi.stubGlobal("innerWidth", 700);
  localStorage.setItem("trantor.browser.defaultMode", "column");
  await mount(); await click('[aria-label="Browser"]');
  expect(host.querySelector('[aria-label="Preview drawer"]')).toBeTruthy();
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(host.querySelector('[aria-label="Preview drawer"]')).toBeNull();
  expect(host.querySelector('[aria-label="Preview rail"]')).toBeNull();
  await act(async () => { togglePanel("right"); });
  expect(host.querySelector('[aria-label="Preview drawer"]')).toBeTruthy();
});
it("uses the same device width beside an open document", async () => {
  localStorage.setItem("trantor.browser.defaultMode", "column");
  await mount(); await click('[aria-label="Browser"]');
  await act(async () => setOpenIntent(project, { kind: "file", path: "a.ts" }));
  await click('[aria-label="Browser"]');
  await click('[aria-label="Phone"]'); await click('[role="menuitemradio"][aria-label="iPhone SE"]');
  expect(host.querySelector<HTMLElement>('[aria-label="Preview peek"]')?.style.width).toBe("391px");
  await click('[aria-label="Close browser"]');
  expect(host.querySelector('[aria-label="Preview peek"]')).toBeNull();
  expect(host.querySelector('[aria-label^="Peek preview"]')).toBeNull();
});
it("keeps an explicitly closed browser closed when the last document closes", async () => {
  localStorage.setItem("trantor.browser.defaultMode", "column");
  await mount(); await click('[aria-label="Browser"]');
  await act(async () => setOpenIntent(project, { kind: "file", path: "a.ts" }));
  await click('[aria-label="Browser"]'); await click('[aria-label="Close browser"]');
  await click('[aria-label="Close a.ts"]');
  expect(host.querySelector('[data-browser-mode="closed"]')).toBeTruthy();
  expect(host.querySelector('[data-testid="browser-region"]')).toBeNull();
});

it.each([700, 1800])("keeps browser state per project across switches and restart at width %i", async width => {
  vi.stubGlobal("innerWidth", width);
  const alpha = project;
  const beta = `${project}-other`;
  await mount(); await click('[aria-label="Browser"]');
  await click('[aria-label="Wide browser"]');
  const visit = async (next: string) => { project = next; current = page(first); await mount(); };
  await visit(beta);
  expect(host.querySelector('[data-browser-mode="closed"]')).toBeTruthy();
  await click('[aria-label="Browser"]');
  expect(host.querySelector('[data-browser-mode="side"]')).toBeTruthy();
  await visit(alpha);
  expect(host.querySelector('[data-browser-mode="wide"]')).toBeTruthy();
  await visit(beta);
  expect(host.querySelector('[data-browser-mode="side"]')).toBeTruthy();
  if (width === 700) expect(host.querySelector('[aria-label="Preview drawer"]')).toBeTruthy();
  await act(async () => root.unmount()); root = createRoot(host); await mount();
  expect(host.querySelector('[data-browser-mode="side"]')).toBeTruthy();
  await click('[aria-label="Close browser"]');
  await visit(alpha); await visit(beta);
  expect(host.querySelector('[data-browser-mode="closed"]')).toBeTruthy();
});
