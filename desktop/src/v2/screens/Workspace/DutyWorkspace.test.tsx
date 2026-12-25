// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type Peer } from "../../../shared/api/client";
import { WorkspaceScreen } from "./index";
import { DEFAULT_PANES, WorkspacePanesContext } from "./panes";

let host: HTMLDivElement;
let root: Root;
let peers: Peer[];
let commands: string[];
let failPeers: boolean;
let action: (command: string) => Promise<string>;
const wake = { wakes: new Map(), start: vi.fn(), bringIn: vi.fn() };
const duty: Peer = { session: "claude:trantor-duty", project: "trantor-duty", kind: "agent", online: true,
  machine: "MacBook-Example", status: "idle", lastSeen: 1_800_000_000_000 };
const client = new HubClient("http://hub.test", async ({ path }) => {
  if (path.startsWith("/peers") && failPeers) throw new Error("Hub unreachable");
  return { status: 200, body: JSON.stringify(path.startsWith("/peers") ? { peers }
    : path.startsWith("/tasks") ? { tasks: [] } : path.startsWith("/holds") ? { holds: [] } : { proposals: [], messages: [] }) };
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  peers = [duty]; commands = []; failPeers = false; wake.start.mockClear();
  action = async command => { peers = [{ ...duty, online: command === "duty_start" }]; return "ok"; };
  vi.spyOn(client, "streamEvents").mockReturnValue(() => {});
  mockIPC(command => {
    commands.push(command);
    if (command === "duty_start" || command === "duty_stop") return action(command);
    if (command === "herdr_seats" || command === "subagents_list") return "[]";
    if (command === "plugin:event|listen") return 1;
    if (command === "git_panel") throw new Error("not a git repository");
    return null;
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});
const mount = async () => {
  await act(async () => root.render(<WorkspacePanesContext.Provider value={{ ...DEFAULT_PANES, TerminalPane: () => <div data-duty-terminal /> }}>
    <WorkspaceScreen client={client} project="trantor-duty" onNavigate={() => {}} wake={wake} orchestratorLive={false} />
  </WorkspacePanesContext.Provider>));
};
const button = (label: string) => [...host.querySelectorAll("button")].find(b => b.textContent === label);
const click = async (label: string) => {
  const target = button(label);
  expect(target).toBeDefined();
  await act(async () => target?.click());
};

it("shows the running duty peer without starting an orchestrator or reading a checkout", async () => {
  await mount();
  expect(host.textContent).toContain("Duty seat");
  expect(host.textContent).toContain("Running");
  expect(host.textContent).toContain("idle");
  expect(host.textContent).toContain("MacBook-Example");
  expect(host.textContent).toContain("Last seen");
  expect(host.querySelector("time")?.dateTime).toBe(new Date(duty.lastSeen!).toISOString());
  expect(host.textContent).not.toMatch(/Start orchestrator|No orchestrator|Source control|Choose the folder/);
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(commands).not.toEqual(expect.arrayContaining(["git_panel"]));
  expect(commands).not.toEqual(expect.arrayContaining(["orchestrator_open"]));
  expect(commands).not.toEqual(expect.arrayContaining(["project_wake"]));
  expect(wake.start).not.toHaveBeenCalled();
  expect(host.querySelector("[data-duty-terminal]")).not.toBeNull();
  expect(host.textContent).toContain("Message claude");
  expect(host.textContent).toContain("Project and source-control settings do not apply.");
});

it("stops and restarts through duty commands and refreshes peer presence", async () => {
  await mount();
  await click("Stop");
  expect(host.textContent).toContain("Stopped");
  expect(button("Restart")).toBeDefined();
  await click("Restart");
  expect(host.textContent).toContain("Running");
  expect(commands.filter(command => command.startsWith("duty_"))).toEqual(["duty_stop", "duty_start"]);
  expect(wake.start).not.toHaveBeenCalled();
});

it.each([[], [{ ...duty, online: false }], [{ ...duty, status: "down: runner stopped" }],
  [{ ...duty, kind: "tool" }], [{ ...duty, project: "other", session: "claude:other" }]].map(rows => ({ rows })))(
  "offers restart when no duty agent is running ($rows)", async ({ rows }) => {
    peers = rows;
    await mount();
    expect(host.textContent).toContain("Stopped");
    expect(button("Restart")).toBeDefined();
    expect(button("Stop")).toBeUndefined();
    expect(host.textContent).not.toContain("Start orchestrator");
  },
);

it("prefers the live duty peer over an older offline registration", async () => {
  peers = [{ ...duty, session: "codex:trantor-duty", online: false }, duty];
  await mount();
  expect(host.textContent).toContain("Running");
  expect(host.textContent).toContain("claude:trantor-duty");
});

it("reports peer read errors without claiming duty stopped and retries the read", async () => {
  failPeers = true;
  await mount();
  expect(host.textContent).toContain("Duty status unavailable");
  expect(host.textContent).toContain("Hub unreachable");
  expect(host.textContent).not.toContain("Stopped");
  expect(button("Restart")).toBeUndefined();
  failPeers = false;
  await click("Retry");
  expect(host.textContent).toContain("Running");
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("retains the service state on action failure and allows retry", async () => {
  peers = [];
  action = async () => { throw new Error("keepalive could not load"); };
  await mount();
  await click("Restart");
  expect(host.textContent).toContain("Stopped");
  expect(host.textContent).toContain("keepalive could not load");
  expect(button("Restart")).toBeDefined();
  action = async () => { peers = [duty]; return "ok"; };
  await click("Restart");
  expect(host.textContent).toContain("Running");
  expect(host.textContent).not.toContain("keepalive could not load");
});

it("blocks duplicate service actions while one is pending", async () => {
  let finish: (value: string) => void = () => {};
  action = () => new Promise(resolve => { finish = resolve; });
  await mount();
  await click("Stop");
  const busy = host.querySelector<HTMLButtonElement>('button[aria-busy="true"]');
  expect(busy).not.toBeNull();
  await act(async () => busy?.click());
  expect(commands.filter(command => command === "duty_stop")).toHaveLength(1);
  await act(async () => { finish("ok"); });
});

it("refreshes duty presence while open and stops polling on unmount", async () => {
  vi.useFakeTimers();
  const read = vi.spyOn(client, "peers");
  await mount();
  peers = [];
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  expect(host.textContent).toContain("Stopped");
  await act(async () => root.render(null));
  const count = read.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(12_000); });
  expect(read).toHaveBeenCalledTimes(count);
});
