// @vitest-environment happy-dom
// #14592: the palette's jump group: open projects, not-open projects and seats; Tab filters to what needs you; Enter goes there.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HubClient, Peer } from "../../shared/api/client";
import { Palette } from "./Palette";
import { jumpHits } from "./jump";

vi.mock("../../shared/api/client", async importActual => ({ ...(await importActual<object>()), hubForProject: vi.fn(async () => "http://hub"), HubClient: class { events = async () => ({ events: [] }); } }));
vi.mock("../../shared/tasks", () => ({ loadTasks: vi.fn(async () => []) }));
vi.mock("../code/fileApi", () => ({ searchFiles: vi.fn(async () => []) }));
vi.mock("../../v2/ui/useMachineId", () => ({ useOwnMachineId: () => "mac-1" }));

const peers: Peer[] = [
  { session: "codex-8:crebral-scribe", project: "crebral-scribe", status: "blocked: asking", online: true, kind: "agent" },
  { session: "kimi-2:trantor", project: "trantor", status: "working", online: true, kind: "agent" },
];
vi.mock("../../shared/presence", () => ({ usePeers: () => ({ peers, error: null }) }));
const decisions: Record<string, number> = { "crebral-scribe": 2 };
vi.mock("../../v2/shell/decisionsAdapter", () => ({ useDecisionsFor: () => (p: string) => decisions[p] ?? 0 }));

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let host: HTMLDivElement;
let root: Root;
const onClose = vi.fn();
const onJumpProject = vi.fn();
const onJumpSeat = vi.fn();
const onOpenCard = vi.fn();

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
const input = () => document.querySelector<HTMLInputElement>("input")!;
const type = (value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input(), value);
  input().dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (k: string) => act(() => { input().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const rows = () => [...document.querySelectorAll('[role="option"]')].map(o => o.textContent ?? "");

async function mount() {
  act(() => root.render(
    <Palette scope={{ kind: "global" }} projects={["trantor", "crebral-scribe", "crebral-health"]} searchProjects={[]}
      client={{} as HubClient} openProjects={["trantor"]} live={["trantor"]}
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
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("palette jump group", () => {
  it("lists open, not-open and seat results for a query, each with its state", async () => {
    await mount();
    type("cre");
    const r = rows();
    expect(r.some(t => t.includes("crebral-scribe") && t.includes("not open, opens it") && t.includes("2 decisions"))).toBe(true);
    expect(r.some(t => t.includes("crebral-health") && t.includes("not open, opens it"))).toBe(true);
    type("trantor");
    expect(rows().some(t => t.includes("trantor") && t.includes("orchestrator live"))).toBe(true);
    type("codex");
    expect(rows().some(t => t.includes("codex-8 in crebral-scribe") && t.includes("seat") && t.includes("needs you"))).toBe(true);
  });

  it("Tab toggles the Needs you filter down to items with decisions", async () => {
    await mount();
    type("cre");
    expect(rows()).toHaveLength(3);
    key("Tab");
    expect(document.querySelector('button[aria-pressed="true"]')).not.toBeNull();
    expect(rows().every(t => t.includes("crebral-scribe"))).toBe(true);
    expect(rows()).toHaveLength(2);
    key("Tab");
    expect(rows()).toHaveLength(3);
  });

  it("Enter opens a project, opens a not-open project, and takes a seat to its project", async () => {
    await mount();
    type("trantor");
    key("Enter");
    expect(onJumpProject).toHaveBeenLastCalledWith("trantor");
    type("crebral-health");
    key("Enter");
    expect(onJumpProject).toHaveBeenLastCalledWith("crebral-health");
    type("codex");
    key("Enter");
    expect(onJumpSeat).toHaveBeenCalledWith("crebral-scribe", "codex-8");
    key("Escape");
    expect(onClose).toHaveBeenCalled();
  });

  it("Arrow keys move the selection", async () => {
    await mount();
    type("cre");
    key("ArrowDown");
    key("Enter");
    expect(onJumpProject).toHaveBeenLastCalledWith("crebral-scribe");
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
