// @vitest-environment happy-dom
// #14592: the palette's jump group: open projects, not-open projects and seats; Tab filters to what needs you; Enter goes there.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubClient, Peer } from "../../shared/api/client";
import { Palette, type PaletteDeps, type PaletteScope } from "./Palette";
import { registerCommands } from "../../v2/shell/commands";
import { jumpHits } from "./jump";

const peers: Peer[] = [
  { session: "codex-8:example-project-b", project: "example-project-b", status: "blocked: asking", online: true, kind: "agent" },
  { session: "kimi-2:trantor", project: "trantor", status: "working", online: true, kind: "agent" },
];
const decisions = new Map([["example-project-b", 2]]);
const deps: Partial<PaletteDeps> = {
  loadProject: async () => ({ cards: [], events: [] }),
  searchFiles: async () => [],
  usePeers: () => ({ peers, error: null }),
  useOwnMachineId: () => "mac-1",
  useDecisionsFor: () => (p: string) => decisions.get(p) ?? 0,
};

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onJumpProject = vi.fn();
const onJumpSeat = vi.fn();
const onOpenCard = vi.fn();

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const input = () => document.querySelector<HTMLInputElement>("input")!;
const type = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (k: string) => act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const rows = () => [...document.querySelectorAll('[role="option"]')].map(o => o.textContent ?? "");

async function mount(scope: PaletteScope = { kind: "global" }, overrides: Partial<PaletteDeps> = {}, onOpenFile = vi.fn()) {
  act(() => root.render(
    <Palette scope={scope} activeProject="trantor" onOpenFile={onOpenFile} projects={["trantor", "example-project-b", "example-project-a"]} searchProjects={[]}
      // SAFETY: the injected hooks never read the client, so the empty stand-in is never touched.
      client={{} as HubClient} deps={{ ...deps, ...overrides }} openProjects={["trantor"]} live={["trantor"]}
      onClose={onClose} onJumpProject={onJumpProject} onJumpSeat={onJumpSeat} onOpenCard={onOpenCard} />,
  ));
  await flush();
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  for (const f of [onClose, onJumpProject, onJumpSeat, onOpenCard]) f.mockClear();
});
afterEach(async () => { await flush(); act(() => root.unmount()); host.remove(); });

describe("palette jump group", () => {
  it("lists open, not-open and seat results for a query, each with its state", async () => {
    await mount();
    await type("example-project");
    const r = rows();
    expect(r.some(t => t.includes("example-project-b") && t.includes("not open, opens it") && t.includes("2 decisions"))).toBe(true);
    expect(r.some(t => t.includes("example-project-a") && t.includes("not open, opens it"))).toBe(true);
    await type("trantor");
    expect(rows().some(t => t.includes("trantor") && t.includes("orchestrator live"))).toBe(true);
    await type("codex");
    expect(rows().some(t => t.includes("codex-8 in example-project-b") && t.includes("seat") && t.includes("needs you"))).toBe(true);
  });

  it("the reachable Needs you control filters items with decisions", async () => {
    await mount();
    await type("example-project");
    expect(rows()).toHaveLength(3);
    act(() => { document.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click(); });
    expect(document.querySelector('button[aria-pressed="true"]')).not.toBeNull();
    expect(rows().every(t => t.includes("example-project-b"))).toBe(true);
    expect(rows()).toHaveLength(2);
    act(() => { document.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click(); });
    expect(rows()).toHaveLength(3);
  });

  it("Enter opens a project, opens a not-open project, and takes a seat to its project", async () => {
    await mount();
    await type("trantor");
    key("Enter");
    expect(onJumpProject).toHaveBeenLastCalledWith("trantor");
    await type("example-project-a");
    key("Enter");
    expect(onJumpProject).toHaveBeenLastCalledWith("example-project-a");
    await type("codex");
    key("Enter");
    expect(onJumpSeat).toHaveBeenCalledWith("example-project-b", "codex-8");
    key("Escape");
    expect(onClose).toHaveBeenCalled();
  });

  it("Arrow keys move the selection", async () => {
    await mount();
    await type("example-project");
    key("ArrowDown");
    key("Enter");
    expect(onJumpProject).toHaveBeenLastCalledWith("example-project-b");
  });
});

describe("jumpHits", () => {
  const base = { projects: ["a", "b"], open: ["a"], live: [], seats: [], decisionsFor: () => 0, needsYou: false };
  it("leaves #id and @assignee queries to the card search", () => {
    expect(jumpHits({ ...base, query: "#12" })).toEqual([]);
    expect(jumpHits({ ...base, query: "@codex" })).toEqual([]);
  });
  it("puts open projects before not-open ones with no query", () => {
    expect(jumpHits({ ...base, query: "" }).map(h => h.kind === "jump-project" && h.project)).toEqual(["a", "b"]);
  });
});


describe("scoped commands and search", () => {
  it("runs a fuzzy command and explains unavailable commands without running them", async () => {
    const run = vi.fn();
    const stop = registerCommands([
      { id: "test.board", title: "Go to Board", group: "Go to", run, aliases: ["kanban"] },
      { id: "test.panel", title: "Toggle bottom panel", group: "View", when: () => false, unavailableReason: "Open Developer Workspace", run },
    ]);
    try {
      await mount(); await type("> bottom"); key("Enter");
      expect(rows()).toEqual(["Toggle bottom panelOpen Developer WorkspaceView"]);
      expect(run).not.toHaveBeenCalled();
      await type("> kanban"); key("Enter"); expect(run).toHaveBeenCalledOnce();
      expect(onClose).toHaveBeenCalledOnce();
    } finally { act(() => stop()); }
  });

  it("preserves #card and @assignee queries and switches project/global scope", async () => {
    const loadProject = vi.fn(async (project: string) => ({ cards: [{ project, id: project === "trantor" ? 12 : 23, title: "Ship shell", status: "doing", assignee: "codex" }], events: [] }));
    await mount({ kind: "project", project: "trantor" }, { loadProject });
    expect(loadProject.mock.calls.map(c => c[0])).toEqual(["trantor"]);
    await type("#12"); expect(rows()).toHaveLength(1); key("Enter");
    expect(onOpenCard).toHaveBeenCalledWith("trantor", 12);
    await type("@codex"); expect(rows()).toHaveLength(1);
    act(() => { const select = document.querySelector<HTMLSelectElement>('select[aria-label="Search scope"]')!; select.value = "global"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    await flush(); expect(rows()).toHaveLength(3);
    expect(input().value).toBe("@codex");
  });

  it("opens file hits with their path, not just their project", async () => {
    const openFile = vi.fn();
    await mount({ kind: "project", project: "trantor" }, { searchFiles: async () => ["src/main.ts"] }, openFile);
    await type("main"); await flush(); key("Enter");
    expect(openFile).toHaveBeenCalledWith("trantor", "src/main.ts");
  });

  it("shows failed sources, retries them and clears an empty query", async () => {
    const loadProject = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ cards: [], events: [] });
    await mount({ kind: "project", project: "trantor" }, { loadProject });
    expect(document.querySelector('[role="alert"]')?.textContent).toContain("Search unavailable for trantor");
    act(() => { [...document.querySelectorAll("button")].find(b => b.textContent === "Retry")!.click(); });
    await flush(); expect(document.querySelector('[role="alert"]')).toBeNull();
    await type("zzzzmissing"); await flush();
    act(() => { [...document.querySelectorAll("button")].find(b => b.textContent === "Clear search")!.click(); });
    expect(input().value).toBe("");
  });

  it("contains keyboard focus and exposes the selected result to assistive technology", async () => {
    await mount();
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-modal")).toBe("true");
    expect(input().getAttribute("role")).toBe("combobox");
    key("ArrowDown");
    const selected = document.getElementById(input().getAttribute("aria-activedescendant")!);
    expect(selected?.getAttribute("aria-selected")).toBe("true");
    key("Tab"); expect(document.querySelector('button[aria-pressed="true"]')).toBeNull();
  });
});
