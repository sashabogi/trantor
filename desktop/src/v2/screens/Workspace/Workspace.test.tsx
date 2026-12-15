// @vitest-environment happy-dom
// #13987: the Workspace reads real peers, selection drives the inspector, and every send goes the classic way.
// Fakes sit at the boundaries only: the hub transport, the Tauri IPC, and the two heavy panes injected through panes.tsx.
import { act, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { HubClient, type Card, type FileHold, type Peer } from "../../../shared/api/client";
import type { Composer } from "../../../features/chat/Composer";
import { surfaceFor, type HerdrSeat } from "../../../features/workspace/herdr";
import type { PaneTarget } from "../../../features/workspace/paneTargets";
import { closeCardSheet, currentCardSheet } from "../../shell/cardIntent";
import { takeOpenIntent } from "../../shell/openIntent";
import { openWorkspaceSeat, takeWorkspaceSeat } from "../../shell/seatIntent";
import { getCommands } from "../../shell/commands";
import { ShortcutLayer } from "../../shell/ShortcutLayer";
import { WorkspaceScreen } from "./index";
import { resetOpenTabs } from "../Code/useTabs";
import { tabKey } from "./tabState";
import type { BrowserState } from "./browserModel";
import { ComposerAdapter } from "./ComposerAdapter";
import { DEFAULT_PANES, WorkspacePanesContext, type WorkspacePanes } from "./panes";
import { gridColumns, takesSeatMessage, visibleSeats, type SeatView } from "./seatModel";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PANES: Pick<WorkspacePanes, "TerminalPane" | "RightPanel"> = {
  TerminalPane: ({ agent }) => <div data-testid="terminal" data-agent={agent} />,
  RightPanel: () => <aside aria-label="Project panel" />,
};
const withPanes = (node: ReactNode) => <WorkspacePanesContext.Provider value={{ ...DEFAULT_PANES, ...PANES }}>{node}</WorkspacePanesContext.Provider>;

const now = Date.now();
const PEERS: Peer[] = [
  { session: "codex-8:trantor", project: "trantor", online: true, lastSeen: now, status: "working · card 13970", kind: "agent", llm: "codex" },
  { session: "glm-5:trantor", project: "trantor", online: true, lastSeen: now, status: "idle", kind: "agent", llm: "glm" },
  { session: "deepseek:trantor", project: "trantor", online: false, lastSeen: now - 2 * 3600_000, kind: "agent", llm: "deepseek" },
  { session: "MacBook-Example:trantor", project: "trantor", online: true, lastSeen: now },
  { session: "kimi-9:other", project: "other", online: true, lastSeen: now, kind: "agent" },
];
// The crew catalog the CLI serves: three installed, enabled agents with quota.
const CREW = JSON.stringify({ agents: [
  { id: "codex", label: "Codex", launch: "codex", cli: "codex", installed: true, enabled: true, isDefault: true, homepage: "https://codex", install: "npm i -g codex" },
  { id: "kimi", label: "Kimi", launch: "kimi", cli: "kimi", installed: true, enabled: true, isDefault: false, homepage: "https://kimi", install: "npm i -g kimi" },
  { id: "glm", label: "GLM", launch: "glm:zai-coding-plan", cli: "opencode", installed: true, enabled: true, isDefault: false, homepage: "https://glm", install: "npm i -g opencode" },
], balances: [] });
const CARDS = [{ id: 13970, project: "trantor", title: "Restore at login", status: "doing", assignee: "codex-8:trantor" }];
const HOLD: FileHold = { id: 7, project: "trantor", file: "src/a.ts", session: "codex-8:trantor", other: "glm-5:trantor", status: "pending", ts: now };

// #14514: tasks may carry optional stamps (updated/ts) the slim hub rows really send.
type HubReply = { peers: Peer[] } | { tasks: Card[] } | { holds: FileHold[] } | { ok: boolean; id: number };
type Calls ={ path: string; method: string; body: string | null }[];
function fakeClient(calls: Calls, holds: FileHold[] = [], peers: Peer[] = PEERS) {
  return new HubClient("http://hub.test", async ({ method, path, body }) => {
    calls.push({ path, method, body });
    const json = (reply: HubReply) => ({ status: 200, body: JSON.stringify(reply) });
    if (path.startsWith("/peers")) return json({ peers });
    if (path.startsWith("/tasks")) return json({ tasks: CARDS });
    if (path.startsWith("/holds")) return json({ holds });
    return json({ ok: true, id: 1 });
  });
}

let host: HTMLDivElement;
let root: Root;
let ipc: { command: string; args: unknown }[];
let localPanes: HerdrSeat[];
// #14633: the file listing the Files tree reads (kept tiny; the tree only mounts on the Files view).
const TREE_ROOTS = JSON.stringify([{ name: "README.md", path: "README.md", dir: false, status: "" }]);
// #14513: what browser_state answers in this test; null is the away/empty core.
let browserStateReply: BrowserState | null = null;
let mem: Map<string, string>;
beforeEach(() => {
  ipc = [];
  localPanes = [];
  mockIPC((command, args) => {
    ipc.push({ command, args });
    if (command === "browser_state") return browserStateReply;
    if (command === "herdr_seats") return JSON.stringify(localPanes);
    if (command === "identity_name") return "operator";
    if (command === "project_files") return TREE_ROOTS;
    if (command === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", push: false, commit: true } });
    if (command === "git_panel") return JSON.stringify({ branch: "seat/codex-8", upstream: null, ahead: 1, behind: null, status: [], counts: [], log: [] });
    if (command === "seat_diff") return JSON.stringify({ branch: "seat/codex-8", base: "main", files: [{ path: "a.ts", plus: 3, minus: 1, untracked: false }], patch: "" });
    if (command === "pane_send") return { outcome: "delivered", error: null };
    if (command === "workspace_cli") {
      // SAFETY: workspace_cli is invoked with { project, args } by the crew control bridge.
      const argv = (args as { project: string; args: string[] }).args;
      if (argv[0] === "helper" && argv[1] === "stop") localPanes = localPanes.filter(p => p.surface !== argv[2]);
      return argv[0] === "agent-settings" || argv[0] === "balances" ? CREW : JSON.stringify({ ok: true, action: argv[0], seat: argv[1] ?? "" });
    }
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  // #14030: a fresh store per test. The Workspace persists the picked seat and layout, which leaked between
  // tests where the runtime has a real localStorage, and a bare localStorage does not exist where it has none.
  mem = new Map();
  browserStateReply = null;
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetOpenTabs(); });

const mountScreen = async (client: HubClient, onNavigate: ComponentProps<typeof WorkspaceScreen>["onNavigate"] = () => {}) => {
  await act(async () => { root.render(withPanes(<WorkspaceScreen client={client} project="trantor" onNavigate={onNavigate} />)); });
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
};
const click = (el: Element | null) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const typeInto = (el: HTMLInputElement | HTMLTextAreaElement | null, text: string) => act(async () => {
  if (!el) throw new Error("no field to type into");
  const proto = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
// #14241: seats render as role=tab joined to the pane below, so the strip's queries find tabs.
// #14365: crew tabs are icon-only, named by aria-label; helper tabs still carry their text.
const tabText = (b: Element | null | undefined) => `${b?.getAttribute("aria-label") ?? ""}${b?.textContent ?? ""}`;
const chipFor = (name: string) => [...host.querySelectorAll('[role="tab"]')].find(b => tabText(b).includes(name)) ?? null;
const terminalAgents = () => [...host.querySelectorAll('[data-slot="seat"] [data-testid=terminal]')].map(t => t.getAttribute("data-agent"));

describe("seat strip", () => {
  it("keeps a remote seat selected as the source-control scope", async () => {
    mem.set("trantor.v2.mode", "orchestrator");
    const peers = PEERS.map(p => p.session === "codex-8:trantor" ? { ...p, machine: "server-1" } : p);
    await mountScreen(fakeClient([], [], peers));
    await click(chipFor("codex-8"));
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(host.querySelector('[data-review-band]')?.textContent).toContain("Reviewing codex-8's work");
  });

  it("activates Workspace panes and reflects each focused or tiled seat's working state", async () => {
    mem.set("trantor.v2.workspace.filesOpen", "false");
    await mountScreen(fakeClient([]));
    const terminal = host.querySelector('[data-testid="terminal"]');
    const work = terminal?.closest("[data-v2-pane]");
    expect(work?.getAttribute("data-working")).toBe("true");
    await act(async () => terminal?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    expect(work?.getAttribute("data-active")).toBe("true");
    const changes = host.querySelector('[data-region="center"] [data-v2-pane]');
    expect(changes).not.toBeNull();
    await act(async () => changes?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    expect(work?.hasAttribute("data-active")).toBe(false);
    expect(changes?.getAttribute("data-active")).toBe("true");
    expect(host.querySelector('aside[aria-label="Files rail"]')?.hasAttribute("data-v2-pane")).toBe(true);
    await click(host.querySelector('button[aria-label="Open files"]'));
    expect(host.querySelector('aside[aria-label="Source control"] [data-v2-pane]')).not.toBeNull();
    await click(chipFor("glm-5"));
    expect(work?.hasAttribute("data-working")).toBe(false);
    await click(host.querySelector('[role="group"][aria-label="Layout"] button[title="Grid: every seat"]'));
    const tiles = [...host.querySelectorAll('[data-testid="terminal"]')].map(t => t.closest("[data-v2-pane]"));
    expect(tiles.map(t => t?.hasAttribute("data-working"))).toEqual([true, false]);
    await act(async () => tiles[0]?.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    expect(host.querySelectorAll("[data-v2-pane][data-active]")).toHaveLength(1);
    expect(tiles[0]?.getAttribute("data-active")).toBe("true");
  });

  it("shows a tab per live seat of this project, the offline count and the add button (#14241)", async () => {
    await mountScreen(fakeClient([]));
    expect(host.querySelectorAll('[role="tablist"][aria-label="Seats"] [role="tab"]')).toHaveLength(2);
    expect(tabText(chipFor("codex-8"))).toContain("working on card 13970");
    expect(tabText(chipFor("glm-5"))).toContain("ready");
    // #14351: the "N seats live" counter is gone; the tabs already show it.
    expect(host.textContent).not.toContain("seats live");
    expect(chipFor("kimi-9")).toBeNull();
    expect(chipFor("MacBook")).toBeNull();
    expect(host.textContent).toContain("+1 offline");
    expect(host.querySelector('button[aria-label="Add a seat"]')).not.toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Layout"]')).not.toBeNull();
  });

  it("orders seat tabs with orchestrator pinned first, then waiting, finished, working, idle (#16258)", async () => {
    localPanes = [{ project: "trantor", agent: "orch", surface: "s1", kind: "orch", status: "idle" }];
    const peers: Peer[] = [
      { session: "kimi-9:trantor", project: "trantor", online: true, lastSeen: now - 1_000, status: "idle", kind: "agent", llm: "kimi" },
      { session: "deepseek-2:trantor", project: "trantor", online: true, lastSeen: now - 2_000, status: "working · card 2", kind: "agent", llm: "deepseek" },
      { session: "glm-5:trantor", project: "trantor", online: true, lastSeen: now - 3_000, status: "done", kind: "agent", llm: "glm" },
      { session: "codex-8:trantor", project: "trantor", online: true, lastSeen: now - 4_000, status: "blocked: needs approval", kind: "agent", llm: "codex" },
      { session: "MacBook-Example:trantor", project: "trantor", online: true, lastSeen: now - 5_000 },
    ];
    await mountScreen(fakeClient([], [], peers));
    const names = [...host.querySelectorAll('[role="tablist"][aria-label="Seats"] [role="tab"]')]
      .map(t => (t.getAttribute("aria-label") ?? "").split(",")[0]);
    expect(names).toEqual(["orchestrator", "codex-8", "glm-5", "deepseek-2", "kimi-9"]);
  });

  it("focuses the requested seat tab when a workspace seat intent arrives (#16258)", async () => {
    openWorkspaceSeat("trantor", "glm-5:trantor");
    await mountScreen(fakeClient([]));
    expect(chipFor("glm-5")?.getAttribute("aria-selected")).toBe("true");
    expect(terminalAgents()).toEqual(["glm-5"]);
    expect(takeWorkspaceSeat("trantor")).toBeNull();
    await act(async () => { openWorkspaceSeat("trantor", "codex-8:trantor"); });
    expect(chipFor("codex-8")?.getAttribute("aria-selected")).toBe("true");
    expect(terminalAgents()).toEqual(["codex-8"]);
  });
});

// #14264: helpers have terminal tabs and pane controls without acquiring crew identities.
describe("helper panes", () => {
  it("shows helpers after crew, excludes them from the count and messages, and stops by pane", async () => {
    localPanes = [
      { project: "trantor", kind: "helper", agent: "review", surface: "w1:p2", status: "working" },
      { project: "trantor", kind: "helper", agent: "review", surface: "w1:p3", status: "idle" },
      { project: "other", kind: "helper", agent: "hidden", surface: "w2:p1", status: "working" },
    ];
    await mountScreen(fakeClient([]));
    const tabs = [...host.querySelectorAll('[role="tablist"][aria-label="Seats"] [role="tab"]')];
    expect(tabs.map(t => t.getAttribute("aria-label"))).toEqual([expect.stringContaining("codex-8, working on card 13970"), expect.stringContaining("glm-5, ready"), expect.stringMatching(/^review \(helper\), /), expect.stringMatching(/^review \(helper\), /)]);
    // #14264: helper tabs retain their terminal avatar beside the visible badge and status.
    expect(tabs[2].querySelector('[data-variant="full"]')).not.toBeNull();
    // #14265: a helper is an icon tab as wide as a seat's, its kind and elapsed time under it.
    const under = (t: Element) => [...(t.parentElement?.querySelectorAll("[data-tab-badge] > span") ?? [])].map(l => l.textContent);
    expect(under(tabs[2])).toEqual(["helper", expect.stringMatching(/^\d+s$/)]);
    expect(under(tabs[3])).toEqual(["helper", "done"]);
    const width = (t: Element) => (t.parentElement instanceof HTMLElement ? t.parentElement.style.width : null);
    expect(width(tabs[2])).toBe("76px");
    expect(width(tabs[2])).toBe(width(tabs[0]));
    expect(tabs[2].getAttribute("title")).toBe("review");
    await click(tabs[2]);
    expect(terminalAgents()).toEqual(["helper:w1:p2"]);
    expect(host.querySelector('[data-slot="seat"] input[placeholder*="Message"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Send to review"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Message review"]')).toBeNull();
    expect(await surfaceFor("trantor", "helper:w1:p2")).toEqual({ surface: "w1:p2", machine: null });
    expect(await surfaceFor("trantor", "helper:w1:p3")).toEqual({ surface: "w1:p3", machine: null });
    await click(host.querySelector('button[aria-label="Stop review"]'));
    expect(ipc).toContainEqual({ command: "workspace_cli", args: { project: "trantor", args: ["helper", "stop", "w1:p2", "--json"] } });
    expect(host.querySelectorAll('button[aria-label="Stop review"]')).toHaveLength(0);
    expect(host.querySelector('button[aria-label="Dismiss review"]')).not.toBeNull();
    expect(host.textContent).not.toContain("reviewrunninghelper");
  });

  it("shows a finished helper's exit summary and dismisses its pane", async () => {
    localPanes = [{ project: "trantor", kind: "helper", agent: "review · exit 9 · 12s", surface: "w1:p4", status: "idle" }];
    await mountScreen(fakeClient([]));
    const tab = chipFor("review · exit 9 · 12s");
    expect(tab?.getAttribute("title")).toBe("review · exit 9 · 12s");
    expect(tab?.parentElement?.querySelector("[data-tab-badge]")?.textContent).toBe("helperdone");
    await click(host.querySelector('button[aria-label="Dismiss review · exit 9 · 12s"]'));
    expect(ipc).toContainEqual({ command: "workspace_cli", args: { project: "trantor", args: ["helper", "stop", "w1:p4", "--json"] } });
    expect(chipFor("review · exit 9 · 12s")).toBeNull();
  });

  it("includes helper terminals in Split and Grid", async () => {
    localPanes = [{ project: "trantor", kind: "helper", agent: "check", surface: "w1:p4", status: "working" }];
    await mountScreen(fakeClient([]));
    await click(chipFor("check"));
    await click(host.querySelector('[role="group"][aria-label="Layout"] button[aria-label="Split"]'));
    expect(terminalAgents()).toEqual(["helper:w1:p4", "codex-8"]);
    await click(host.querySelector('[role="group"][aria-label="Layout"] button[aria-label="Grid"]'));
    expect(terminalAgents()).toEqual(["codex-8", "glm-5", "helper:w1:p4"]);
    expect(takesSeatMessage({ isOrchestrator: false, isHelper: true })).toBe(false);
  });
});

describe("selection and inspector", () => {
  it("selecting a seat swaps the inspector, the terminal and the card chip", async () => {
    await mountScreen(fakeClient([]));
    expect(terminalAgents()).toEqual(["codex-8"]);
    expect(host.querySelector('button[aria-label="More actions for codex-8"]')).not.toBeNull();
    expect(host.textContent).toContain("#13970");
    expect(host.textContent).toContain("seat/codex-8 ↑1");
    // #14351: the project-wide autonomy chip, hub status and "context not reported" left the seat bar for the hover card.
    expect(host.textContent).not.toContain("New sessions: asks first");
    expect(host.textContent).not.toContain("context not reported");
    await click(chipFor("glm-5"));
    expect(terminalAgents()).toEqual(["glm-5"]);
    expect(host.querySelector('button[aria-label="More actions for glm-5"]')).not.toBeNull();
    expect(host.textContent).not.toContain("#13970");
  });

  it("the orchestrator's row shows the card it works on now, never its oldest open card (#14514)", async () => {
    // The operator's screenshot: the row read a September spike stuck in testing while the
    // orchestrator worked newer cards. The hub serves tasks oldest-first, so this fixture
    // puts the stale card FIRST — the card it touched last must still win.
    localPanes = [{ project: "trantor", agent: "MacBook-Example:Example-Project-L", surface: "s1", kind: "orch", status: "working" }];
    const tasks = [
      { id: 9743, project: "trantor", title: "Spike: run fast-jev-compaction fully local", status: "testing", assignee: "MacBook-Example:trantor", updated: now - 60 * 86_400_000 },
      { id: 13970, project: "trantor", title: "Restore at login", status: "doing", assignee: "codex-8:trantor" },
      { id: 14516, project: "trantor", title: "The browser contract, wave 2", status: "doing", assignee: "MacBook-Example:trantor", updated: now - 5 * 60_000 },
    ];
    const client = new HubClient("http://hub.test", async ({ path }) => {
      const json = (reply: HubReply) => ({ status: 200, body: JSON.stringify(reply) });
      if (path.startsWith("/peers")) return json({ peers: PEERS });
      if (path.startsWith("/tasks")) return json({ tasks });
      if (path.startsWith("/holds")) return json({ holds: [] });
      return json({ ok: true, id: 1 });
    });
    await mountScreen(client);
    expect([...host.querySelectorAll('[role="group"][aria-label="Seat views"] button')].map(b => b.textContent)).toEqual(["Session", "Browser"]);
    // The orchestrator leads the strip and is picked first: its row reads the touched-last card.
    expect(host.textContent).toContain("#14516");
    expect(host.textContent).toContain("The browser contract, wave 2");
    expect(host.textContent).not.toContain("9743");
    expect(host.textContent).not.toContain("Spike: run fast-jev-compaction");
  });

  it("Grid shows every live seat's terminal and a header click focuses that seat", async () => {
    await mountScreen(fakeClient([]));
    await click(host.querySelector('[role="group"][aria-label="Layout"] button[title="Grid: every seat"]'));
    expect(terminalAgents()).toEqual(["codex-8", "glm-5"]);
    await click(host.querySelector('button[title="Open glm-5 full size"]'));
    expect(terminalAgents()).toEqual(["glm-5"]);
  });

  it("Grid tile headers wear the compact astronaut at 24px beside the name and activity (#14365)", async () => {
    await mountScreen(fakeClient([]));
    await click(host.querySelector('[role="group"][aria-label="Layout"] button[title="Grid: every seat"]'));
    const head = host.querySelector('button[title="Open codex-8 full size"]');
    const astro = head?.querySelector<HTMLElement>('[data-variant="compact"]');
    expect(astro?.getAttribute("aria-label")).toBe("codex-8, working");
    expect(astro?.style.getPropertyValue("--s")).toBe("24px");
    expect(head?.textContent).toContain("codex-8");
    expect(head?.textContent).toContain("working on card 13970");
    expect(head?.querySelectorAll('[role="img"]')).toHaveLength(1);
  });

  // #14619: the review opens here, in the centre, on THIS seat's worktree history; no Code lens.
  it("reviews the seat's worktree as a document beside Terminal", async () => {
    const go = vi.fn();
    await mountScreen(fakeClient([]), go);
    await click(host.querySelector('button[aria-label="More actions for codex-8"]'));
    await click([...host.querySelectorAll('[role="menuitem"]')].find(e => e.textContent === "Review codex-8's worktree") ?? null);
    expect(go).toHaveBeenCalledWith("workspace");
    expect(takeOpenIntent("trantor")).toBeUndefined();
    expect(host.querySelector('[role="tab"][id="doc-tab-history:codex-8"]')).not.toBeNull();
    // #14636: with a document in front the seat views hide; the pinned agent tab is the way back.
    expect(host.querySelector('[aria-label="Seat views"]')).toBeNull();
    const back = host.querySelector('[role="tab"][aria-label$="agent tab"]');
    expect(back).not.toBeNull();
    expect(back?.closest('[data-variant="documents"]')).not.toBeNull();
    expect(back?.closest('[aria-label="Pinned view"]')).not.toBeNull();
    expect(back?.getAttribute("aria-selected")).toBe("false");
    await click(back ?? null);
    expect(back?.getAttribute("aria-selected")).toBe("true");
    expect(back?.parentElement?.getAttribute("data-active")).toBe("true");
    expect(back?.className).not.toContain("--v2-accent-solid");
    expect(back?.parentElement?.style.background).toBe("var(--v2-bg)");
    expect(host.querySelector('[data-slot="documents"]')?.classList.contains("hidden")).toBe(true);
  });

  it("Swap on a seat offers every agent but its own: no GLM row on glm-5, and the CLI swaps the seat (#14062)", async () => {
    await mountScreen(fakeClient([]));
    await click(chipFor("glm-5"));
    await click(host.querySelector('button[aria-label="More actions for glm-5"]'));
    await click([...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(e => e.textContent === "Swap agent") ?? null);
    const items = [...host.querySelectorAll<HTMLElement>('[role="menu"][aria-label^="Swap glm-5"] [role="menuitem"]')];
    expect(items.some(e => e.textContent?.startsWith("GLM"))).toBe(false);
    expect(items.some(e => e.textContent?.startsWith("Kimi"))).toBe(true);
    await act(async () => { items.find(e => e.textContent?.startsWith("Kimi"))?.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    await click([...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(e => e.textContent === "Swap to Kimi") ?? null);
    // SAFETY: ipc records every Tauri call as { command, args }; the crew bridge sends { project, args }.
    const swap = ipc.filter(c => c.command === "workspace_cli").map(c => (c.args as { project: string; args: string[] }).args).find(a => a[0] === "swap");
    expect(swap).toEqual(["swap", "glm-5", "kimi", "--json"]);
  });
});

describe("middle column (#14351)", () => {
  // SAFETY: ipc records every Tauri call as { command, args }; the crew bridge sends { project, args }.
  const stopped = () => ipc.some(c => c.command === "workspace_cli" && (c.args as { args: string[] }).args[0] === "down");
  const wait = (ms: number) => act(async () => { await new Promise(r => setTimeout(r, ms)); });

  it("draws icon-only crew tabs with the full-body astronaut and merges the active one into the pane (#14365)", async () => {
    await mountScreen(fakeClient([]));
    const codex = chipFor("codex-8");
    // Just the astronaut: no name or activity text, no separate state dot, the name rides on the aria-label.
    expect(codex?.textContent).toBe("");
    expect(codex?.querySelectorAll("span.truncate")).toHaveLength(0);
    expect(codex?.getAttribute("aria-label")).toBe("codex-8, working on card 13970");
    // The operator: tall tabs with the whole animated astronaut (typing, tapping, waving), not just the head.
    expect(codex?.querySelector('[data-variant="full"]')?.getAttribute("aria-label")).toBe("codex-8, working");
    expect(codex?.querySelector('[data-variant="compact"]')).toBeNull();
    // #14916: the astronaut is the one picture; the working shape on the corner is decorative beside the words.
    expect(codex?.querySelectorAll('[role="img"]:not([data-status-glyph])')).toHaveLength(1);
    expect(codex?.querySelector('[aria-hidden] [data-status-glyph="working"]')).not.toBeNull();
    expect(codex?.parentElement?.querySelector(".ws-sweep")).not.toBeNull();
    expect(chipFor("glm-5")?.parentElement?.querySelector(".ws-sweep")).toBeNull();
    expect(codex?.parentElement?.getAttribute("data-active")).toBe("true");
    expect(codex?.parentElement?.className).toContain("border-t-[var(--v2-accent)]");
    expect(codex?.parentElement?.style.width).toBe("76px");
    expect(chipFor("glm-5")?.parentElement?.getAttribute("data-active")).toBeNull();
  });

  // Operator: "the top of the tab that's colored actually matches their branding color ... so they can be
  // easily distinguishable." Full brand colour on the active tab, the same colour softened on the rest.
  it("gives every crew tab a top edge in its own brand colour (#14365)", async () => {
    await mountScreen(fakeClient([]));
    const top = (name: string) => chipFor(name)?.parentElement?.style.borderTopColor ?? "";
    expect(top("codex-8").toLowerCase()).toMatch(/^(#4dd6a8|rgb\(77, 214, 168\))$/);
    // inactive: the same brand colour at ~70% (#5ea0f5 + alpha 0xb3)
    expect(top("glm-5").toLowerCase()).toMatch(/^(#5ea0f5b3|rgba\(94, 160, 245, 0\.70?\d*\))$/);
    expect(top("glm-5")).not.toBe(top("codex-8"));
  });

  it("puts the hold on the tab: needs you overrides and says what", async () => {
    await mountScreen(fakeClient([], [HOLD]));
    expect(tabText(chipFor("codex-8"))).toContain("needs you: approve edit a.ts");
    expect(chipFor("codex-8")?.querySelector('[data-state="needs"]')).not.toBeNull();
  });

  it("shows the hover card after a rest, with a row only where the seat has something to say", async () => {
    await mountScreen(fakeClient([]));
    const tab = chipFor("codex-8")?.parentElement;
    await act(async () => { tab?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
    expect(host.querySelector('[role="tooltip"]')).toBeNull();
    await wait(450);
    const card = host.querySelector('[role="tooltip"]');
    expect(card).not.toBeNull();
    const rows = [...(card?.querySelectorAll("[data-row]") ?? [])].map(r => r.getAttribute("data-row"));
    expect(rows).toEqual(["Doing", "Branch", "Changes", "May do"]);
    expect(card?.textContent).toContain("+3");
    expect(card?.textContent).toContain("asks first");
    expect(card?.className).toContain("pointer-events-none");
    // #14365: the card head is the full astronaut scene at 48px beside the seat's name and state.
    const scene = card?.querySelector<HTMLElement>('[data-variant="full"]');
    expect(scene?.getAttribute("aria-label")).toBe("codex-8, working");
    expect(scene?.style.getPropertyValue("--s")).toBe("48px");
    expect(card?.textContent).toContain("codex-8");
    await act(async () => { tab?.dispatchEvent(new MouseEvent("pointerout", { bubbles: true })); });
    expect(host.querySelector('[role="tooltip"]')).toBeNull();
    // glm-5 has no card and no worktree facts in this fixture beyond the branch: no Doing row.
    const glm = chipFor("glm-5")?.parentElement;
    await act(async () => { glm?.dispatchEvent(new MouseEvent("pointerover", { bubbles: true })); });
    await wait(450);
    expect([...host.querySelectorAll('[role="tooltip"] [data-row]')].map(r => r.getAttribute("data-row"))).not.toContain("Doing");
  });

  it("keeps strip actions without the retired recording controls", async () => {
    await mountScreen(fakeClient([]));
    expect([...host.querySelectorAll("button")].some(b => b.textContent === "Record")).toBe(false);
    await click(host.querySelector('button[aria-label="More strip actions"]'));
    const items = [...host.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Strip actions"] [role="menuitem"]')];
    expect(items.map(i => i.textContent)).toEqual(["Preview seat states", "All seats"]);
    expect(host.textContent).not.toContain("Drill Mode");
  });

  // #14365: the operator wanted to watch every state play; the preview walks the tabs through them,
  // staggered so several show at once, without touching any agent, and stops on demand.
  it("Preview seat states walks the tabs through the states and Stop puts them back", async () => {
    await mountScreen(fakeClient([]));
    const states = () => [...host.querySelectorAll('[role="tablist"][aria-label="Seats"] [role="tab"] [data-variant="full"]')].map(e => e.getAttribute("data-state"));
    const before = states();
    await click(host.querySelector('button[aria-label="More strip actions"]'));
    const item = [...host.querySelectorAll<HTMLElement>('[role="menu"][aria-label="Strip actions"] [role="menuitem"]')].find(i => i.textContent === "Preview seat states");
    await act(async () => { item?.click(); });
    const during = states();
    expect(during[0]).toBe("working");
    expect(during[1]).toBe("waiting");
    expect(host.textContent).toContain("Previewing · Stop");
    await click([...host.querySelectorAll("button")].find(b => b.textContent?.includes("Previewing · Stop")) ?? null);
    expect(states()).toEqual(before);
    expect(host.textContent).not.toContain("Previewing · Stop");
  });

  it("the seat bar replaces the inspector: view tabs, card link, Message focuses the input, no disabled hand off", async () => {
    await mountScreen(fakeClient([]));
    const views = [...host.querySelectorAll('[role="group"][aria-label="Seat views"] button')];
    expect(views.map(v => v.textContent)).toEqual(["Terminal", "Changes1", "Browser"]);
    expect(host.querySelector('button[aria-label="Hand off codex-8\'s session"]')).toBeNull();
    expect(host.textContent).not.toContain("Hand off");
    await click(host.querySelector('button[aria-label="Card #13970"]'));
    expect(currentCardSheet()).toEqual({ project: "trantor", id: 13970 });
    closeCardSheet();
    await click(host.querySelector('button[aria-label="More actions for codex-8"]'));
    await click([...host.querySelectorAll('[role="menuitem"]')].find(e => e.textContent === "Message codex-8") ?? null);
    await act(async () => { await new Promise(r => requestAnimationFrame(() => r(null))); });
    expect(document.activeElement?.id).toBe("v2-seatmsg");
    expect(host.querySelector<HTMLInputElement>("input#v2-seatmsg")?.placeholder).toBe("Message codex-8 at its next turn");
  });

  it("folds only the narrow column, retaining signals, counts and the card action", async () => {
    const observers: { callback: ResizeObserverCallback; element?: Element }[] = [];
    vi.stubGlobal("ResizeObserver", class {
      record: { callback: ResizeObserverCallback; element?: Element };
      constructor(callback: ResizeObserverCallback) { this.record = { callback }; observers.push(this.record); }
      observe(element: Element) { this.record.element = element; }
      disconnect() {}
      unobserve() {}
    });
    await mountScreen(fakeClient([], [HOLD]));
    const group = host.querySelector('[role="group"][aria-label="Seat views"]')!;
    // #14618: the workspace observes its own width too; the seat bar's observer is the innermost one.
    const around = observers.filter(o => o.element?.contains(group));
    const observer = around.find(o => around.every(m => m === o || !o.element?.contains(m.element ?? null)));
    expect(observer).toBeDefined();
    await act(async () => {
      // SAFETY: SeatBar reads only contentRect.width; this observer fixture supplies that field.
      observer!.callback([{ contentRect: { width: 420 } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    const buttons = [...group.querySelectorAll("button")];
    expect(buttons.map(b => b.getAttribute("aria-label"))).toEqual(["Terminal", "Changes", "Browser"]);
    expect(buttons.map(b => b.textContent)).toEqual(["", "1", ""]);
    expect(buttons[0].querySelector('[role="img"][data-status-glyph="needs"]')).not.toBeNull();
    const card = host.querySelector('button[aria-label="Card #13970"]');
    expect(card?.textContent).toBe("#13970");
    await click(card);
    expect(currentCardSheet()).toEqual({ project: "trantor", id: 13970 });
    closeCardSheet();
    expect(host.querySelector('[data-seat-content] [data-testid="terminal"]')).not.toBeNull();
    await act(async () => {
      // SAFETY: SeatBar reads only contentRect.width; this observer fixture supplies that field.
      observer!.callback([{ contentRect: { width: 800 } } as ResizeObserverEntry], {} as ResizeObserver);
    });
    expect(buttons[0].textContent).toBe("Terminal");
    expect(card?.textContent).toContain("Restore at login");
  });

  it("Stop seat asks for confirmation before the crew stops it", async () => {
    await mountScreen(fakeClient([]));
    await click(host.querySelector('button[aria-label="More actions for codex-8"]'));
    await click([...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(e => e.textContent === "Stop seat") ?? null);
    expect(stopped()).toBe(false);
    await click([...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(e => e.textContent === "Stop codex-8") ?? null);
    await wait(20);
    expect(stopped()).toBe(true);
  });

  it("tiles carry the terminal ground, the needs-you edge and a header that names the activity", async () => {
    await mountScreen(fakeClient([], [HOLD]));
    await click(host.querySelector('[role="group"][aria-label="Layout"] button[aria-label="Grid"]'));
    const tiles = [...host.querySelectorAll<HTMLElement>("[data-v2-pane]")].filter(t => t.className.includes("group/tile"));
    expect(tiles.length).toBe(2);
    expect(tiles.every(t => t.className.includes("bg-[var(--v2-terminal)]") && t.className.includes("rounded-lg"))).toBe(true);
    const needing = tiles.find(t => t.hasAttribute("data-needs"));
    expect(needing?.className).toContain("!border-[var(--v2-warn)]");
    expect(needing?.textContent).toContain("needs you: approve edit a.ts");
  });

  // #14505: the Browser tab is the project's; maximize fills the Workspace and Esc restores it.
  it("the Browser tab opens, maximizes over the Workspace and Esc puts the columns back", async () => {
    await mountScreen(fakeClient([]));
    await click([...host.querySelectorAll('[role="group"][aria-label="Seat views"] button')].find(v => v.textContent === "Browser") ?? null);
    expect(ipc.find(c => c.command === "browser_state")?.args).toEqual({ project: "trantor" });
    expect(host.textContent).toContain("Nothing open");
    expect(ipc.filter(c => c.command === "browser_open")).toHaveLength(1);
    expect(host.querySelector("aside[aria-label='Session column']")).not.toBeNull();
    expect(host.querySelector('[role="tablist"][aria-label="Seats"]')).not.toBeNull();
    await click(host.querySelector('button[aria-label="Maximize the browser"]'));
    expect(host.querySelector("aside[aria-label='Session column']")).toBeNull();
    expect(host.querySelector('[role="tablist"][aria-label="Seats"]')).toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Seat views"]')).toBeNull();
    expect(ipc.filter(c => c.command === "browser_set_rect").length).toBeGreaterThanOrEqual(1);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(host.querySelector("aside[aria-label='Session column']")).not.toBeNull();
    expect(host.querySelector('[role="tablist"][aria-label="Seats"]')).not.toBeNull();
    expect(host.querySelector('button[aria-label="Maximize the browser"]')).not.toBeNull();
  });
});

describe("sending", () => {
  it("the seat message line sends through the hub client to that seat", async () => {
    const calls: Calls = [];
    await mountScreen(fakeClient(calls));
    await typeInto(host.querySelector("input#v2-seatmsg"), "run the drill");
    await click(host.querySelector('button[aria-label="Send to codex-8"]'));
    const sent = calls.find(c => c.path === "/send");
    expect(JSON.parse(sent?.body ?? "{}")).toMatchObject({ to: "codex-8:trantor", text: "run the drill", project: "trantor", from: "operator" });
  });

  it("an approval is answered in place via the hold decision", async () => {
    const calls: Calls = [];
    await mountScreen(fakeClient(calls, [HOLD]));
    expect(host.textContent).toContain("Allow codex-8 to edit");
    expect(tabText(chipFor("codex-8"))).toContain("needs you");
    await click([...host.querySelectorAll("button")].find(b => b.textContent === "Go") ?? null);
    const decided = calls.find(c => c.path === "/hold/decide");
    expect(JSON.parse(decided?.body ?? "{}")).toEqual({ id: 7, project: "trantor", status: "go" });
  });

  it("the 2.0 composer sends through the classic pane_send path", async () => {
    const onSent = vi.fn();
    const props: ComponentProps<typeof Composer> = {
      project: "trantor", target: "pane-1", live: true, liveWhy: "", model: "claude-opus-5-5", modelSource: "reported", working: false,
      userTexts: [], context: { tokens: 10, window: 100, frac: 0.1 }, fontStep: "m", onFontStep: () => {}, onSent,
      onLongRunChange: () => {}, onDispatch: () => {},
    };
    await act(async () => { root.render(<ComposerAdapter {...props} />); });
    await typeInto(host.querySelector("textarea"), "ship it");
    await click(host.querySelector('button[aria-label="Send"]'));
    expect(ipc.find(c => c.command === "pane_send")?.args).toEqual({ target: "pane-1", text: "ship it" });
    expect(onSent).toHaveBeenCalled();
    expect(host.querySelector("textarea")?.value).toBe("");
  });
});

const seat = (key: string): SeatView => {
  const target: PaneTarget = { key, label: key, agent: key, brand: key, session: `${key}:trantor`, online: true, isOrchestrator: false };
  return { key, label: key, agent: key, brand: key, session: target.session, presence: "ready", words: "ready", isOrchestrator: false, target };
};

describe("pure model", () => {
  it("gives the message box to crew seats and not to the orchestrator (#14254)", () => {
    expect(takesSeatMessage(seat("codex-8"))).toBe(true);
    expect(takesSeatMessage({ ...seat("orchestrator"), isOrchestrator: true })).toBe(false);
  });

  it("tiles like the crew launcher and picks the seats each layout shows", () => {
    expect([1, 2, 3, 4, 5, 9].map(gridColumns)).toEqual([1, 2, 2, 2, 3, 3]);
    const live = [seat("a"), seat("b"), seat("c")];
    expect(visibleSeats("focus", live, live[1]).map(x => x.key)).toEqual(["b"]);
    expect(visibleSeats("split", live, live[1]).map(x => x.key)).toEqual(["b", "a"]);
    expect(visibleSeats("grid", live, live[1]).map(x => x.key)).toEqual(["a", "b", "c"]);
  });
});

it("shows a peer-list failure with its reason and recovers when reopened", async () => {
  let offline = true;
  const client = new HubClient("http://hub.test", async ({ path }) => {
    if (path.startsWith("/peers") && offline) throw new Error("hub unavailable for maintenance");
    const reply = path.startsWith("/peers") ? { peers: [] } : path.startsWith("/tasks") ? { tasks: [] } : { holds: [] };
    return { status: 200, body: JSON.stringify(reply) };
  });
  await mountScreen(client);
  expect(host.textContent).toContain("Can't reach the hub.");
  expect(host.textContent).toContain("hub unavailable for maintenance");
  expect(host.textContent).not.toContain("Reading seats");
  offline = false;
  await act(async () => { root.unmount(); });
  root = createRoot(host);
  await mountScreen(client);
  expect(host.textContent).not.toContain("Can't reach the hub.");
  expect(host.textContent).not.toContain("Reading seats");
});

// #14513: the Workspace's last tab reopens per project, and a Browser tab only when the
// project's browser really has a page.
describe("reopen state", () => {
  const selected = () => [...host.querySelectorAll('[role="group"][aria-label="Seat views"] button')]
    .find(t => t.getAttribute("aria-pressed") === "true")?.textContent ?? "";
  const workTab = (label: string) => [...host.querySelectorAll('[role="group"][aria-label="Seat views"] button')]
    .find(t => (t.textContent ?? "").startsWith(label)) ?? null;

  it("a remembered tab reopens for the project", async () => {
    mem.set(tabKey("trantor"), "changes");
    await mountScreen(fakeClient([]));
    expect(selected()).toContain("Changes");
  });

  it("a stray stored value is ignored and Terminal stands", async () => {
    mem.set(tabKey("trantor"), "files");
    await mountScreen(fakeClient([]));
    expect(selected()).toContain("Terminal");
  });

  it("a remembered Browser tab reopens when the project's browser has a page", async () => {
    mem.set(tabKey("trantor"), "browser");
    browserStateReply = { project: "trantor", url: "https://github.com", title: "GitHub", loading: false, can_back: true, can_forward: false,
      popped_out: false, driver: null, held_by_user: false, pages: [{ id: "p1", url: "https://github.com", title: "GitHub", loading: false, driver: null }],
      active_page: "p1", zoom: 1, user_agent: "Safari", emulation: null };
    await mountScreen(fakeClient([]));
    expect(selected()).toContain("Browser");
    expect(ipc.find(c => c.command === "browser_state")?.args).toEqual({ project: "trantor" });
  });

  it("a remembered Browser tab falls back to Terminal when no page is open", async () => {
    mem.set(tabKey("trantor"), "browser");
    browserStateReply = { project: "trantor", url: "", title: "", loading: false, can_back: false, can_forward: false,
      popped_out: false, driver: null, held_by_user: false, pages: [], active_page: "", zoom: 1, user_agent: "Safari", emulation: null };
    await mountScreen(fakeClient([]));
    expect(selected()).toContain("Terminal");
    // the Browser tab never mounted, so its placeholder never opened a browser
    expect(ipc.filter(c => c.command === "browser_open")).toHaveLength(0);
  });

  it("picking a tab remembers it, and the choice never crosses projects", async () => {
    const client = fakeClient([]);
    await mountScreen(client);
    await click(workTab("Changes"));
    expect(mem.get(tabKey("trantor"))).toBe("changes");
    await act(async () => { root.render(withPanes(<WorkspaceScreen client={client} project="other" onNavigate={() => {}} />)); });
    expect(selected()).toContain("Terminal");
    expect(mem.has(tabKey("other"))).toBe(false);
  });
});

it("offers Start inside Workspace with crew seats but no hosted orchestrator", async () => {
  const start = vi.fn();
  const props = { client: fakeClient([]), project: "trantor", onNavigate: vi.fn(), wake: { wakes: new Map(), start } };
  await act(async () => { root.render(withPanes(<WorkspaceScreen {...props} orchestratorLive={false} />)); });
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === "Start orchestrator");
  expect(button).toBeDefined();
  await click([...host.querySelectorAll("button")].find(b => b.textContent === "Sessions") ?? null);
  expect(host.querySelector('[role="dialog"][aria-label="Sessions"]')).not.toBeNull();
  await click([...host.querySelectorAll("button")].find(b => b.textContent === "Close") ?? null);
  await act(async () => button?.click());
  expect(start).toHaveBeenCalledWith("trantor");
  await act(async () => { root.render(withPanes(<WorkspaceScreen {...props} orchestratorLive />)); });
  expect([...host.querySelectorAll("button")].find(b => b.textContent === "Start orchestrator")).toBeUndefined();
});

// #14633: new file is findable — ⌘N and the palette's New file… open the Files column on the tree's
// inline create input, from anywhere in the Workspace (the ShortcutLayer runs the registered chord).
describe("new file (#14633)", () => {
  const mountWithChords = async (client: HubClient, onSearch: () => void = () => {}) => {
    await act(async () => {
      root.render(withPanes(<>
        <ShortcutLayer project="trantor" screen="workspace" mode="orchestrator" onMode={() => {}} onNavigate={() => {}} onSearch={onSearch} />
        <WorkspaceScreen client={client} project="trantor" onNavigate={() => {}} />
      </>));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  };
  const nameInput = () => host.querySelector<HTMLInputElement>('input[aria-label="file name"]');
  const pressWindow = (init: KeyboardEventInit) =>
    act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { cancelable: true, ...init })); });

  it("⌘N opens the Files column on the tree's create input", async () => {
    await mountWithChords(fakeClient([]));
    expect(host.querySelector('[role="tree"]')).toBeNull();
    expect(nameInput()).toBeNull();
    await pressWindow({ key: "n", metaKey: true });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(host.querySelector('aside[aria-label="Source control"]')).not.toBeNull();
    expect(host.querySelector('[role="tree"]')).not.toBeNull();
    expect(nameInput()).not.toBeNull();
  });

  it("the palette lists New file… and running it opens the create input", async () => {
    // S4: ⌘⇧P opens the shell's one "Search and commands" palette; it lists the registered commands.
    const onSearch = vi.fn();
    await mountWithChords(fakeClient([]), onSearch);
    await pressWindow({ key: "P", metaKey: true, shiftKey: true });
    expect(onSearch).toHaveBeenCalledTimes(1);
    const command = getCommands().find(c => c.title.startsWith("New file…"));
    expect(command).toBeDefined();
    await act(async () => { await command?.run(); });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(host.querySelector('[role="tree"]')).not.toBeNull();
    expect(nameInput()).not.toBeNull();
  });
});

it("openWorkspaceSeat focuses the orchestrator chat when jumping to __orchestrator__ (#16259)", async () => {
  localPanes = [{ surface: "pane-0", project: "trantor", agent: "claude", kind: "orch", status: "idle" }];
  mem.set("trantor.v2.workspace.chatOpen", "false");
  const panes: WorkspacePanes = {
    ...DEFAULT_PANES,
    TerminalPane: ({ agent }) => <div data-testid="terminal" data-agent={agent} />,
    RightPanel: () => (
      <div data-v2-chat>
        <textarea aria-label="Message the orchestrator" />
      </div>
    ),
  };
  await act(async () => {
    root.render(
      <WorkspacePanesContext.Provider value={panes}>
        <WorkspaceScreen client={fakeClient([])} project="trantor" onNavigate={() => {}} />
      </WorkspacePanesContext.Provider>,
    );
  });
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });
  await click(host.querySelector('[aria-label="Open session"]'));
  const terminal = host.querySelector('[aria-label="Session view"] button:last-child');
  await click(terminal);
  expect(host.querySelector("[data-v2-chat] textarea")?.closest("[inert]")).toBeTruthy();

  await act(async () => { openWorkspaceSeat("trantor", "__orchestrator__"); });
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });

  const chatBox = host.querySelector<HTMLTextAreaElement>("[data-v2-chat] textarea");
  expect(chatBox).not.toBeNull();
  expect(chatBox?.closest("[inert]")).toBeNull();
  expect(document.activeElement).toBe(chatBox);
  takeWorkspaceSeat("trantor");
});

it("keeps one orchestrator session and takes one main-webview drop after face and layout switches", async () => {
  mockWindows("main");
  mockIPC((command, args) => {
    ipc.push({ command, args });
    if (command === "herdr_seats") return JSON.stringify([{ project: "trantor", agent: "claude", surface: "s1", kind: "orch" }]);
    if (command === "chat_watch") return { current: 1, generation: 1, binding: {
      project: "trantor", machine: "mac", seat: "orchestrator", sessionId: "session", pane: "s1", worktree: "/projects/trantor",
    } };
    if (command === "orchestrator_chat") return JSON.stringify([[{ role: "user", blocks: [{ kind: "text", text: "Progress?" }], ts: now }], [], 1,
      { model: "", version: "", branch: "main", context: { tokens: null, window: 0, frac: null } }]);
    if (command === "handoff_states") return [];
    if (command === "sessions_list") return "[]";
    if (command === "attachment_info") return { bytes: 2048, thumb: null };
    if (command === "plugin:window|scale_factor") return 2;
    return null;
  }, { shouldMockEvents: true });
  const panes = { ...DEFAULT_PANES, TerminalPane: PANES.TerminalPane };
  await act(async () => {
    root.render(<WorkspacePanesContext.Provider value={panes}>
      <WorkspaceScreen client={fakeClient([])} project="trantor" onNavigate={() => {}} />
    </WorkspacePanesContext.Provider>);
  });
  const slot = '[data-agent-slot="__orchestrator__"]';
  const transcript = host.querySelector(slot + ' [data-testid="transcript"]');
  expect(transcript?.textContent).toContain("Progress?");
  const composer = host.querySelector<HTMLTextAreaElement>(slot + " [data-v2-composer] textarea");
  await typeInto(composer, "Keep this draft");
  const terminal = host.querySelector(slot + ' [data-testid="terminal"]');
  expect(terminal?.closest("[inert]")).toBeTruthy();
  const face = (label: string) => [...host.querySelectorAll(slot + ' [aria-label="Session view"] button')].find(b => b.textContent === label) ?? null;
  for (const layout of ["Split", "Grid", "Focus"]) {
    const option = host.querySelector(`[aria-label="Layout"] button[title^="${layout}:"]`);
    await click(option);
    expect(option?.getAttribute("aria-pressed")).toBe("true");
    await click(face("Terminal"));
    expect(transcript?.closest("[inert]")).toBeTruthy();
    expect(terminal?.closest("[inert]")).toBeNull();
    await click(face("Chat"));
    expect(host.querySelector(slot + ' [data-testid="transcript"]')).toBe(transcript);
    expect(host.querySelector(slot + ' [data-testid="terminal"]')).toBe(terminal);
    expect(transcript?.closest("[inert]")).toBeNull();
  }
  expect(composer?.value).toBe("Keep this draft");
  expect(ipc.some(c => c.command === "pane_send")).toBe(false);
  expect(host.querySelectorAll("[data-chat-drop-target]")).toHaveLength(1);
  expect(host.querySelector('[data-region="center"]')?.textContent).toContain("Project checkout");
  expect(transcript?.closest("[data-chat-drop-target]")).toBeTruthy();
  vi.spyOn(document, "elementFromPoint").mockReturnValue(transcript);
  await act(async () => { await emit("tauri://drag-drop", { paths: ["/tmp/shot.png"], position: { x: 20, y: 40 } }); });
  expect(host.querySelectorAll(slot + " [data-chip]")).toHaveLength(1);
  expect(ipc.filter(c => c.command === "chat_watch")).toHaveLength(1);
  expect(ipc.filter(c => c.command === "app_log" && JSON.stringify(c.args).includes("drag #15451 frontend composer2 phase=drop"))).toHaveLength(1);
});
