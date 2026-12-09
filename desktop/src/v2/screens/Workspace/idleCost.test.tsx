// @vitest-environment happy-dom
// #14997: the Workspace, left open, spent a whole CPU core. Two things have to stay true for that
// not to come back: a poll that reads what it read last time commits nothing, and no looping
// animation runs while nobody can be watching (the window hidden, or another window in front).
import { act, Profiler, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type HubEvent, type Peer } from "../../../shared/api/client";
import { coalesce, keepSame } from "../../../shared/keepSame";
import { mountAppearance } from "../../ui/appearance";
import { resetOpenTabs } from "../Code/useTabs";
import { WorkspaceScreen } from "./index";
import { DEFAULT_PANES, WorkspacePanesContext, type WorkspacePanes } from "./panes";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const PANES: Pick<WorkspacePanes, "TerminalPane" | "RightPanel"> = {
  TerminalPane: ({ agent }) => <div data-testid="terminal" data-agent={agent} />,
  RightPanel: () => <aside aria-label="Project panel" />,
};

const T0 = 1_800_000_000_000;
/** When the hub last heard each seat: long enough ago that no presence threshold (90s busy, 5m online)
 *  is crossed while the test's clock runs, so the passing of time alone changes nothing on screen. */
const SEEN = T0 - 10 * 60_000;
// A fresh array of fresh objects on every read, as the hub's JSON always is.
const peers = (codexSeen = SEEN): Peer[] => [
  { session: "codex-8:trantor", project: "trantor", online: true, lastSeen: codexSeen, status: "working · card 13970", kind: "agent", llm: "codex" },
  { session: "glm-5:trantor", project: "trantor", online: true, lastSeen: SEEN, status: "idle", kind: "agent", llm: "glm" },
  { session: "MacBook-Pro:trantor", project: "trantor", online: true, lastSeen: SEEN },
];
const CARDS = [{ id: 13970, project: "trantor", title: "Restore at login", status: "doing", assignee: "codex-8:trantor" }];

type HubReply = { peers: Peer[] } | { tasks: typeof CARDS } | { holds: never[] } | { ok: boolean };

let host: HTMLDivElement;
let root: Root;
let reads: Record<string, number>;
let commits: string[];
let codexSeen: number;
let emit: (event: HubEvent) => void;

function fakeClient() {
  const client = new HubClient("http://hub.test", async ({ path }) => {
    const key = path.split("?")[0];
    reads[key] = (reads[key] ?? 0) + 1;
    const json = (reply: HubReply) => ({ status: 200, body: JSON.stringify(reply) });
    if (key === "/peers") return json({ peers: peers(codexSeen) });
    if (key === "/tasks") return json({ tasks: CARDS });
    if (key === "/holds") return json({ holds: [] });
    return json({ ok: true });
  });
  const listeners = new Set<(event: HubEvent) => void>();
  vi.spyOn(client, "streamEvents").mockImplementation(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; });
  emit = event => listeners.forEach(listener => listener(event));
  return client;
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0, toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  reads = {};
  commits = [];
  codexSeen = SEEN;
  mockIPC(command => {
    reads[command] = (reads[command] ?? 0) + 1;
    if (command === "herdr_seats") return JSON.stringify([{ project: "trantor", agent: "codex-8", surface: "s1", kind: "herdr" }]);
    if (command === "subagents_list") return "[]";
    if (command === "identity_name") return "sasha";
    if (command === "project_files") return JSON.stringify([{ name: "README.md", path: "README.md", dir: false, status: "" }]);
    if (command === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", push: false, commit: true } });
    if (command === "git_panel") return JSON.stringify({ branch: "seat/codex-8", upstream: null, ahead: 1, behind: null, status: [], counts: [], log: [] });
    if (command === "workspace_cli") return JSON.stringify({ agents: [], balances: [] });
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetOpenTabs();
});

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const counted = (node: ReactNode) => (
  <Profiler id="workspace" onRender={(_id, phase) => { commits.push(phase); }}>
    <WorkspacePanesContext.Provider value={{ ...DEFAULT_PANES, ...PANES }}>{node}</WorkspacePanesContext.Provider>
  </Profiler>
);
async function mountWorkspace() {
  const client = fakeClient();
  await act(async () => { root.render(counted(<WorkspaceScreen client={client} project="trantor" onNavigate={() => {}} />)); });
  // Past the first reads, and past the one bounded retry the seat's mode read makes (it gives up at 60s, once).
  await pass(SETTLE_MS);
  return client;
}

const POLL_MS = 12_000;
const SETTLE_MS = 61_000;

describe("an open Workspace with nothing new to show", () => {
  it("commits no render across five polls that read the same data", async () => {
    await mountWorkspace();
    expect(host.querySelector('[role="tab"]')).not.toBeNull();
    const before = { ...reads };
    commits.length = 0;
    await pass(POLL_MS * 5);
    // The polls really ran: peers, cards, local panes and sub-agents were each read five more times.
    expect(reads["/peers"] - before["/peers"]).toBeGreaterThanOrEqual(5);
    expect(reads["/tasks"] - before["/tasks"]).toBeGreaterThanOrEqual(5);
    expect(reads.herdr_seats - before.herdr_seats).toBeGreaterThanOrEqual(5);
    expect(reads.subagents_list - before.subagents_list).toBeGreaterThanOrEqual(5);
    expect(commits).toEqual([]);
  });

  it("reads the peers once for a burst of heartbeats, keeps its stream subscription, and does not re-read git", async () => {
    const client = await mountWorkspace();
    const subscriptions = vi.mocked(client.streamEvents).mock.calls.length;
    const before = { ...reads };
    commits.length = 0;
    await act(async () => { for (let i = 0; i < 40; i++) emit({ type: "presence.seen", by: "kimi-9:other", ts: Date.now() }); });
    await pass(1_100);
    // One read when the burst began and one when it ended, per subscriber (the seat strip and the seat list).
    expect(reads["/peers"] - before["/peers"]).toBeLessThanOrEqual(4);
    expect(vi.mocked(client.streamEvents).mock.calls.length).toBe(subscriptions);
    expect(reads.git_panel ?? 0).toBe(before.git_panel ?? 0);
    expect(commits).toEqual([]);
  });

  it("still shows a real change on the next read", async () => {
    await mountWorkspace();
    const tab = () => [...host.querySelectorAll('[role="tab"]')].find(t => (t.getAttribute("aria-label") ?? "").includes("glm-5"));
    expect(tab()?.getAttribute("aria-label")).toContain("ready");
    commits.length = 0;
    codexSeen = SEEN + 5_000;
    await act(async () => { emit({ type: "presence.seen", by: "codex-8:trantor", ts: Date.now() }); });
    await pass(50);
    expect(commits.length).toBeGreaterThan(0);
  });
});

describe("keepSame", () => {
  it("returns the old value when a new read is deeply equal, and keeps unchanged rows when one row changed", () => {
    const old = peers();
    expect(keepSame(old, peers())).toBe(old);
    const next = keepSame(old, peers(SEEN + 1));
    expect(next).not.toBe(old);
    expect(next[0]).not.toBe(old[0]);
    expect(next[1]).toBe(old[1]);
    expect(next[0].lastSeen).toBe(SEEN + 1);
    expect(keepSame<Peer[] | null>(null, old)).toBe(old);
    expect(keepSame({ a: 1, b: [1, 2] }, { a: 1, b: [1, 2, 3] })).toEqual({ a: 1, b: [1, 2, 3] });
    expect(keepSame<Record<string, number>>({ a: 1, b: 2 }, { a: 1 })).toEqual({ a: 1 });
  });

  it("coalesce runs at once, then once more for everything asked inside the window", () => {
    let runs = 0;
    const c = coalesce(() => { runs++; }, 1_000);
    c.ask(); c.ask(); c.ask();
    expect(runs).toBe(1);
    vi.advanceTimersByTime(999);
    expect(runs).toBe(1);
    vi.advanceTimersByTime(1);
    expect(runs).toBe(2);
    vi.advanceTimersByTime(5_000);
    expect(runs).toBe(2);
    c.ask();
    expect(runs).toBe(3);
    c.ask(); c.stop();
    vi.advanceTimersByTime(5_000);
    expect(runs).toBe(3);
  });
});

const css = (path: string) => readFileSync(new FileURL(path, import.meta.url), "utf8");
const SHEETS = ["../../theme.css", "./workspaceMotion.css", "../../ui/appearance.css"].map(css).join("\n");

/** Every `@keyframes name { ... }` in the sheets, by name. */
function keyframes(): Map<string, string> {
  const found = new Map<string, string>();
  for (const m of SHEETS.matchAll(/@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/g)) found.set(m[1], m[2]);
  return found;
}
/** The properties a keyframes body sets. */
const animated = (body: string) => [...new Set([...body.matchAll(/([\w-]+)\s*:/g)].map(m => m[1]))].sort();

describe("looping animations", () => {
  const frames = keyframes();
  const looping = [...new Set([...SHEETS.matchAll(/animation:\s*([\w-]+)[^;}]*\binfinite\b/g)].map(m => m[1]))];

  it("move only transform and opacity, so no frame lays out or repaints the page", () => {
    expect(looping.length).toBeGreaterThan(10);
    // Exceptions held to steps: a 1px border colour the compositor cannot run, and the astronaut's one clock (custom properties).
    const stepped = ["v2-breathe", "v2-sa-clock"];
    for (const name of looping) {
      const body = frames.get(name);
      expect(body, `@keyframes ${name}`).toBeDefined();
      if (stepped.includes(name)) continue;
      expect(animated(body ?? "").filter(p => p !== "transform" && p !== "opacity"), name).toEqual([]);
    }
    for (const rule of SHEETS.matchAll(/animation:\s*v2-breathe([^;}]*)/g)) expect(rule[1]).toContain("steps(");
  });

  it("does not run the working breathe on Workspace panes that have no border to show it", () => {
    expect(SHEETS).toMatch(/\[data-workspace\] \[data-v2-pane\]\[data-working\]:not\(\[data-ws-column\]\) \{ animation: none; \}/);
  });

  it("pause while the window is hidden or another window is in front", () => {
    const pause = /\[data-appearance-hidden="true"\] \*[^{]*\[data-appearance-blurred="true"\] \*[^{]*\{ animation-play-state: paused !important; \}/;
    expect(SHEETS).toMatch(pause);
    let focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    const element = document.createElement("div");
    const unmount = mountAppearance(element);
    try {
      expect([element.dataset.appearanceHidden, element.dataset.appearanceBlurred]).toEqual(["false", "false"]);
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(element.dataset.appearanceHidden).toBe("true");
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(element.dataset.appearanceHidden).toBe("false");
      focused = false;
      window.dispatchEvent(new Event("blur"));
      expect(element.dataset.appearanceBlurred).toBe("true");
      focused = true;
      window.dispatchEvent(new Event("focus"));
      expect(element.dataset.appearanceBlurred).toBe("false");
    } finally { unmount(); }
  });
});
