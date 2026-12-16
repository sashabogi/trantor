// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { resetOpenTabs } from "../Code/useTabs";
import { OmniboxSettings } from "../Settings/OmniboxSettings";
import { CenterTabs } from "./CenterTabs";
import { Omnibox, omniboxUrl } from "./Omnibox";
import { OMNIBOX_SOURCES_KEY, setOmniboxSource } from "./omniboxSources";
import type { SeatView } from "./seatModel";
import { useWorkbench, type Workbench } from "./workbench";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let root: Root;
let host: HTMLDivElement;
let bench: Workbench;
const onSeat = vi.fn();
const native = vi.fn();
const searchFiles = vi.fn<(project: string, query: string) => Promise<string[]>>();
const project = "trantor";
function seat(name: string, status: string): SeatView {
  return { key: `${name}:${project}`, session: `${name}:${project}`, label: name, agent: name, brand: "codex", presence: "working", words: status,
    isOrchestrator: false, target: { session: `${name}:${project}`, agent: name, key: `${name}:${project}`, label: name, brand: "codex", online: true, status, isOrchestrator: false } };
}
const seats = [seat("codex-2", "working · card #16317 · PR #42"), seat("codex-3", "blocked")];
const data = { cards: [], holds: [], proposals: [], pendingAsks: [] };
function Harness() {
  const [open, setOpen] = useState(false);
  bench = useWorkbench(project);
  return <><CenterTabs bench={bench} docsShown onDocument={bench.docs.activate} onSearch={() => setOpen(true)} />
    {open && <Omnibox project={project} bench={bench} seats={seats} data={data} onDocument={bench.docs.activate} onSeat={onSeat} onClose={() => setOpen(false)} />}</>;
}
const options = () => [...document.querySelectorAll<HTMLButtonElement>('[data-omnibox] [role="option"]')];
async function mount() { await act(async () => root.render(<Harness />)); }
async function open() { await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="New tab"]')?.click()); }
async function type(value: string) {
  await act(async () => {
    const input = document.querySelector<HTMLInputElement>('input[aria-label="New tab"]');
    if (!input) throw new Error("Missing omnibox input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(130); });
}
async function pick(text: string) {
  const option = options().find(row => row.textContent?.includes(text));
  expect(option, text).toBeDefined();
  await act(async () => option?.click());
}

beforeEach(() => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key), clear: () => storage.clear() });
  resetOpenTabs();
  onSeat.mockReset(); native.mockReset();
  searchFiles.mockReset().mockResolvedValue([]);
  mockIPC((command, args) => {
    native(command, args);
    if (command === "browser_state") return { pages: [] };
    if (command === "machine_id") return "host-a";
    if (command === "machine_list") return JSON.stringify({ machines: [] });
    if (command === "search_files") {
      // SAFETY: search_files is called by fileApi with the project and query string contract.
      const request = args as { project: string; query: string };
      return searchFiles(request.project, request.query).then(paths => JSON.stringify(paths));
    }
    return null;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

describe("Workspace + omnibox", () => {
  it("opens from +, focuses its field and searches open tabs", async () => {
    await mount();
    act(() => { bench.openHistory(null); bench.openFile("src/main.ts", null); });
    await open();
    expect(document.activeElement?.getAttribute("aria-label")).toBe("New tab");
    await type("history"); await pick("History");
    expect(bench.docs.active?.kind).toBe("history");
    expect(document.querySelector('[data-omnibox]')).toBeNull();
  });
  it("opens a project file from the shared search list", async () => {
    searchFiles.mockResolvedValue(["src/main.ts"]);
    await mount(); await open(); await type("main"); await pick("Project file");
    expect(searchFiles).toHaveBeenCalledWith(project, "main");
    expect(bench.docs.active).toMatchObject({ kind: "file", path: "src/main.ts", scope: null });
  });
  it("focuses an already open dirty file without duplicating it", async () => {
    searchFiles.mockResolvedValue(["src/main.ts"]);
    await mount();
    act(() => bench.openFile("src/main.ts", null));
    const id = bench.docs.activeId ?? "";
    act(() => { bench.docs.markDirty(id, true); bench.openHistory(null); });
    await open(); await type("main");
    expect(options()).toHaveLength(1);
    await pick("Open tab");
    expect(bench.docs.activeId).toBe(id);
    expect(bench.docs.tabs).toHaveLength(2);
    expect(bench.docs.dirty.has(id)).toBe(true);
  });
  it("still focuses an existing file with the open-tabs source disabled", async () => {
    setOmniboxSource("tabs", false);
    searchFiles.mockResolvedValue(["src/main.ts"]);
    await mount(); act(() => { bench.openFile("src/main.ts", null); bench.openHistory(null); });
    await open(); await type("main"); await pick("Open tab");
    expect(bench.docs.tabs).toHaveLength(2);
    expect(bench.docs.active?.path).toBe("src/main.ts");
  });
  it("keeps worktree and project files distinct", async () => {
    searchFiles.mockResolvedValue(["src/main.ts"]);
    await mount(); act(() => bench.openFile("src/main.ts", "codex-2"));
    await open(); await type("main");
    expect(options()).toHaveLength(2);
    await pick("Project file");
    expect(bench.docs.tabs).toHaveLength(2);
    expect(bench.docs.active?.scope).toBeNull();
  });
  it("opens a URL through the right browser without making a document", async () => {
    await mount(); await open(); await type("https://example.com/docs"); await pick("Open in Browser");
    expect(native).toHaveBeenCalledWith("browser_new_page", { project, url: "https://example.com/docs" });
    expect(bench.docs.tabs).toHaveLength(0);
  });
  it("reports URL failures and keeps the picker available", async () => {
    native.mockImplementation(command => { if (command === "browser_state") throw new Error("offline"); });
    await mount(); await open(); await type("https://example.com"); await pick("Open in Browser");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Could not open URL");
    expect(bench.docs.tabs).toHaveLength(0);
  });
  it("uses needs-you ordering and focuses a matching agent", async () => {
    await mount(); await open();
    expect(options().map(row => row.textContent?.split("Agent")[0])).toEqual(["codex-3", "codex-2"]);
    await type("codex-2"); await pick("Agent");
    expect(onSeat).toHaveBeenCalledWith("codex-2:trantor");
    expect(bench.docs.tabs).toHaveLength(0);
  });
  it("reuses card and PR matching from the jump palette", async () => {
    await mount(); await open(); await type("card 16317");
    expect(options()).toHaveLength(1);
    expect(options()[0].textContent).toContain("codex-2");
    await type("PR #42"); await pick("Agent");
    expect(onSeat).toHaveBeenCalledWith("codex-2:trantor");
  });
  it("selects with arrow keys and Enter and closes with Escape", async () => {
    await mount(); await open();
    const input = document.querySelector('input[aria-label="New tab"]');
    act(() => input?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
    act(() => input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(onSeat).toHaveBeenCalledWith("codex-2:trantor");
    await open();
    act(() => document.querySelector('input[aria-label="New tab"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[data-omnibox]')).toBeNull();
  });
  it("ignores stale file responses after the query changes", async () => {
    let resolveOld: (paths: string[]) => void = () => {};
    searchFiles.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; })).mockResolvedValue(["src/new.ts"]);
    await mount(); await open(); await type("old"); await type("new");
    await act(async () => resolveOld(["src/old.ts"]));
    expect(options().map(row => row.textContent).join(" ")).toContain("src/new.ts");
    expect(options().map(row => row.textContent).join(" ")).not.toContain("src/old.ts");
  });
  it("keeps other sources usable when file search fails", async () => {
    searchFiles.mockRejectedValue(new Error("unavailable"));
    await mount(); await open(); await type("codex");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("files could not be searched");
    expect(options()).toHaveLength(2);
  });
  it("persists the settings toggles and excludes every disabled source", async () => {
    await act(async () => root.render(<OmniboxSettings />));
    const switches = [...host.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
    expect(switches).toHaveLength(4);
    for (const toggle of switches) act(() => toggle.click());
    expect(JSON.parse(localStorage.getItem(OMNIBOX_SOURCES_KEY) ?? "null")).toEqual({ tabs: false, files: false, urls: false, agents: false });
    await mount(); act(() => bench.openFile("https://example.com", null));
    await open(); await type("https://example.com");
    expect(options()).toHaveLength(0);
    expect(searchFiles).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("All search sources are off");
  });
  it("falls back to enabled sources for malformed stored preferences", async () => {
    localStorage.setItem(OMNIBOX_SOURCES_KEY, "{broken");
    await mount(); await open(); expect(options()).toHaveLength(2);
  });
});

it.each([
  ["example.com/docs", "https://example.com/docs"], ["localhost:5173", "http://localhost:5173/"],
  ["https://example.com", "https://example.com/"], ["javascript:alert(1)", null], ["file:///tmp/test", null], ["src/index.ts", null], ["two words", null],
])("recognizes web navigation %s", (query, expected) => expect(omniboxUrl(query)).toBe(expected));
