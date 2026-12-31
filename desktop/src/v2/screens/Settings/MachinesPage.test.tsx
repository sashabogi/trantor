// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { createOnboardingStore, type OnboardingStore } from "../../../features/machines/onboardingStore";
import { createMachineTasks, type MachineTasks } from "../../../features/machines/taskStore";
import type { Row, Stream } from "../../../features/machines/onboardingTypes";
import type { KnownProject, MachineShow } from "../../../features/machines/pageModel";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { MachinesPage } from "./MachinesPage";
import { SeatPicker } from "../Agents/SeatPicker";
import { MachineName } from "../../../features/machines/MachineName";
import { machineApi, type Machine, type MachineRemoval } from "../../../features/machines/api";
import { crewApi } from "../../../features/workspace/crewControlApi";
import type { CapacityMachine, SwitchCapacityReport } from "../../../shared/api/capacity";
import type { Crew } from "../Workspace/useCrew";
import { seatMenuItems } from "../Workspace/SeatBar";
import { seatViews } from "../Workspace/seatModel";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const GiB = 1024 ** 3, MiB = 1024 ** 2;
let host: HTMLDivElement;
let root: Root;
let calls: string[][];
let rows: Machine[];
let failure: string;
let removal: MachineRemoval;
let sshConfigHost: string | undefined;
type Answer = MachineShow | (() => Promise<string>);
let shows: Map<string, Answer>;
const answers = (entries: Record<string, Answer>) => new Map(Object.entries(entries));
let known: KnownProject[];
let providers: { provider: string; state: string }[];
let streams: { args: string[]; row: (row: Row) => void; finish: () => Promise<void>; drop: (reason: string) => Promise<void>; cancels: number }[];
let tasks: MachineTasks;
let onboarding: OnboardingStore;
let capacity: () => Promise<SwitchCapacityReport>;
const client = { capacity: () => capacity() };
const machine = { label: "studio-mac", name: "Studio computer", ssh: "worker@studio", versions: "node 22 · trantor 0.18.175 · herdr 1" };
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const page = () => document.body;
const button = (name: string) => [...page().querySelectorAll<HTMLButtonElement>("button")].find(element => element.textContent === name || element.getAttribute("aria-label") === name)!;
const click = async (name: string) => { expect(button(name), name).toBeTruthy(); await act(async () => button(name).click()); await flush(); };
const field = (label: string) => {
  const found = [...page().querySelectorAll<HTMLLabelElement>("label")].find(element => element.textContent?.includes(label));
  // SAFETY: this label is rendered by Input, whose htmlFor points to its HTML input.
  return document.getElementById(found!.htmlFor) as HTMLInputElement;
};
function input(label: string, value: string) {
  const element = field(label);
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); });
}
const text = () => page().textContent ?? "";
const row = (label: string) => page().querySelector(`[data-machine="${label}"]`)?.textContent ?? "";
const project = (name: string) => page().querySelector(`[data-project="${name}"]`)?.textContent ?? "";
const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
const studio = (over: Partial<MachineShow> = {}): MachineShow => ({
  label: "studio-mac", name: "Studio computer", ssh: "worker@studio", answering: true, checkedAt: Date.now() - 65_000,
  os: "macOS", memory: 32 * GiB, trantor: { version: "0.18.273", local: "0.18.274" }, projects: [],
  agents: [{ id: "claude", installed: true, signedIn: false }, { id: "codex", installed: true, signedIn: true }, { id: "kimi", installed: true, signedIn: false }],
  heartbeat: "missing", missing: ["project", "heartbeat"], ready: false, ...over,
});
const ready = (over: Partial<MachineShow> = {}) => studio({
  projects: [{ project: "website", present: true }], heartbeat: "ok", missing: [], ready: true, trantor: { version: "0.18.274", local: "0.18.274" }, ...over,
});
const shownCalls = (label: string) => calls.filter(args => args[1] === "show" && args[2] === label).length;

function fakeStream(): Stream {
  return (args, onRow) => {
    let resolve = () => {};
    let reject = (_error: Error) => {};
    const done = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
    const stream = { args, row: onRow, cancels: 0, finish: async () => { await act(async () => resolve()); await flush(); }, drop: async (reason: string) => { await act(async () => reject(new Error(reason))); await flush(); } };
    streams.push(stream);
    // Like the app: cancel only signals; the run ends later with its own word.
    return { done, cancel: async () => { stream.cancels++; } };
  };
}
const emit = async (at: number, ...list: Row[]) => { await act(async () => list.forEach(item => streams[at].row(item))); };

beforeEach(() => {
  stubMemoryStorage();
  removal = {}; shows = new Map(); known = []; streams = []; providers = [{ provider: "claude", state: "connected" }, { provider: "codex", state: "connected" }, { provider: "kimi", state: "connected" }, { provider: "zai", state: "connected" }];
  tasks = createMachineTasks(fakeStream()); onboarding = createOnboardingStore(fakeStream());
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  calls = []; rows = []; failure = ""; capacity = async () => ({ ts: Date.now(), budgets: { providers: [] }, machines: [] }); sshConfigHost = undefined;
  mockIPC((command, payload) => {
    if (command === "trantor_cli_compatibility") return { compatible: true };
    if (command === "provider_status") return JSON.stringify(providers);
    // SAFETY: these args are passed by machineCommand/crewApi in this test's Tauri boundary.
    const args = (payload as { args: string[] }).args;
    if (command === "config_command") {
      const key = args[3];
      const value = key === "machineLabel" ? "my-laptop" : key.endsWith("eatMachine") ? "" : true;
      return JSON.stringify({ key, value, default: value, configured: false, doc: key });
    }
    calls.push(args);
    if (command === "workspace_cli") return JSON.stringify({ ok: true });
    if (args[1] === "list" && args.includes("--tailnet")) return JSON.stringify({ ok: true, devices: [{ id: "device-1", host: "studio", sshConfigHost, ssh: "192.0.2.45", dns: "studio.tail.test", online: true, os: "macOS" }, { id: "device-2", host: "laptop", ssh: "laptop.tail.test", online: false, os: "linux" }] });
    if (args[1] === "list") return JSON.stringify({ ok: true, machines: rows, local: "my-laptop" });
    if (args[1] === "show") {
      const answer = shows.get(args[2]) ?? ready({ label: args[2] });
      return answer instanceof Function ? answer() : JSON.stringify({ ok: true, ...answer });
    }
    if (args[1] === "projects") return JSON.stringify({ ok: true, projects: known });
    if (args[1] === "rename") { if (failure) return JSON.stringify({ ok: false, reason: failure }); rows = rows.map(item => item.label === args[2] ? { ...item, name: args[4] } : item); return JSON.stringify({ ok: true, label: args[2], name: args[4] }); }
    if (args[1] === "add") { if (failure) return JSON.stringify({ ok: false, reason: failure }); rows = [{ ...machine, name: args[3], ssh: args[5] }]; return JSON.stringify({ ok: true, ...rows[0] }); }
    if (args[1] === "remove") { if (failure) return JSON.stringify({ ok: false, reason: failure }); rows = []; return JSON.stringify({ ok: true, ...removal }); }
    throw new Error(`Unexpected command ${args.join(" ")}`);
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const show = async (query = "") => { await act(async () => root.render(<MachinesPage client={client} query={query} project="demo" projects={["demo"]} tasks={tasks} onboarding={onboarding} />)); await flush(); };
const openMachine = async () => { await show(); await click(button("Open Studio computer") ? "Open Studio computer" : "Finish setup Studio computer"); };
const restart = async () => {
  act(() => root.unmount()); root = createRoot(host);
  await show();
};

async function openAdd() {
  await show();
  await click("Add a machine");
  expect(button("laptop").disabled).toBe(true);
  await click("studio"); input("Machine name", "Studio computer");
}

describe("machine setup", () => {
  it("discovers the tailnet and starts the invitation with the chosen name and projects", async () => {
    const invite = vi.spyOn(onboarding, "invite").mockResolvedValue(undefined);
    await openAdd(); await click("Get the line");
    expect(invite).toHaveBeenCalledWith({ device: "device-1", name: "Studio computer", projects: ["demo"] });
    expect(calls.some(args => args[1] === "add")).toBe(false);
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  });
  it("prefills the device name and leaves SSH setup to the invitation", async () => {
    sshConfigHost = "studio-alias";
    await show();
    await click("Add a machine"); await click("studio");
    expect([...host.querySelectorAll("input")].some(field => field.value === "studio")).toBe(true);
    expect(host.textContent).not.toContain("SSH destination");
    expect(host.textContent).toContain("Create an account for agents");
    expect(host.textContent).toContain("Turn it on first");
  });
  it("retains the existing CLI check-and-add API for prepared machines", async () => {
    failure = "SSH permission denied";
    await expect(machineApi.add("Studio computer", "studio-alias", "device-1")).rejects.toThrow(failure);
    expect(rows).toEqual([]);
    failure = "";
    await machineApi.add("Studio computer", "studio-alias", "device-1");
    expect(calls).toContainEqual(["machine", "add", "--name", "Studio computer", "--ssh", "studio-alias", "--device", "device-1", "--json"]);
    expect(rows[0].name).toBe("Studio computer");
  });
  it("requires confirmation to remove and never asks the crew to stop", async () => {
    rows = [machine]; await openMachine();
    await click("Remove");
    expect(calls.some(args => args[1] === "remove")).toBe(false);
    await click("Cancel"); expect(rows).toHaveLength(1);
    await click("Remove"); await click("Remove machine");
    expect(calls).toContainEqual(["machine", "remove", "studio-mac", "--json"]);
    expect(calls.some(args => args[0] === "down")).toBe(false);
    expect(rows).toEqual([]);
    expect(host.querySelector('[role="dialog"], [role="alertdialog"]')).toBeNull();
  });
  it("shows the saved operator name for a seat location without changing its route ID", async () => {
    rows = [machine]; await act(async () => root.render(<MachineName label="studio-mac" />)); await flush();
    expect(host.textContent).toBe("Studio computer");
  });
});

async function removeMachine() {
  rows = [machine];
  await openMachine();
  await click("Remove"); await click("Remove machine");
}

describe("machine removal cleanup", () => {
  it.each([true, false])("keeps cleanup available after refresh until explicit close (created: %s)", async accountCreated => {
    removal = { command: "echo cleanup-fixture", accountCreated };
    const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
    await removeMachine();
    expect(host.querySelector('[data-machine="studio-mac"]')).toBeNull();
    expect(host.querySelector('[role="dialog"]')?.textContent).toContain("Studio computer removed");
    expect(host.querySelector("pre")?.textContent).toBe(removal.command);
    expect(host.textContent).toContain("Terminal on Studio computer");
    expect(host.textContent).toContain(accountCreated ? "delete the account created for agents" : "remove only Trantor’s key and services");
    await click("Copy");
    expect(copy).toHaveBeenCalledWith(removal.command);
    expect(host.querySelector("pre")?.textContent).toBe(removal.command);
    expect(calls.filter(args => args[1] === "remove")).toHaveLength(1);
    expect(calls.every(args => args[0] === "machine" && ["list", "show", "remove"].includes(args[1]))).toBe(true);
    await click("Close");
    expect(host.querySelector('[role="dialog"]')).toBeNull();
  });
  it("keeps the selectable line when clipboard access fails", async () => {
    removal = { command: "echo cleanup-fixture", accountCreated: false };
    vi.spyOn(navigator.clipboard, "writeText").mockRejectedValue(new Error("clipboard unavailable"));
    await removeMachine(); await click("Copy");
    expect(host.textContent).toContain("Select the line and copy it with your keyboard.");
    expect(host.querySelector("pre")?.getAttribute("tabindex")).toBe("0");
    expect(host.querySelector("pre")?.textContent).toBe(removal.command);
    expect(calls.filter(args => args[1] === "remove")).toHaveLength(1);
  });
  it("keeps a failed removal open and lets it be retried", async () => {
    failure = "Saved route could not be updated";
    await removeMachine();
    expect(host.textContent).toContain("Machine could not be removed");
    expect(rows).toHaveLength(1);
    failure = "";
    removal = { command: "echo cleanup-fixture", accountCreated: true };
    await click("Remove machine");
    expect(host.querySelector("pre")?.textContent).toBe(removal.command);
    expect(rows).toEqual([]);
  });
});

describe("how each machine is doing", () => {
  const beat = (over: Partial<CapacityMachine>): CapacityMachine => ({ machine: "studio-mac", cpuPct: 41, memUsed: 35 * GiB, memTotal: 63 * GiB, ts: Date.now() - 5000, stale: false, seatsOnline: 2, ...over });
  const answer = (...machines: CapacityMachine[]) => { capacity = async () => ({ ts: Date.now(), budgets: { providers: [] }, machines }); };

  it.each([["free", true], ["busy", true], ["full", false], ["away", false]] as const)("beside %s, Ready shows: %s", async (state, ready) => {
    rows = [machine];
    answer(beat({ state }), beat({ machine: "my-laptop", state }));
    await show();
    for (const name of ["studio-mac", "my-laptop"]) {
      expect(row(name)).toContain(state);
      expect(row(name).includes("Ready")).toBe(ready);
    }
  });
  it("lists this Mac and an added one with state, load, memory and agents at work", async () => {
    rows = [machine];
    answer(beat({}), beat({ machine: "my-laptop", cpuPct: 120, seatsOnline: 1 }));
    await show();
    expect(row("my-laptop")).toContain("This Mac");
    expect(row("my-laptop")).toContain("Ready");
    expect(row("my-laptop")).toContain("All your projects · Claude, Codex, Kimi and GLM signed in");
    expect(row("my-laptop")).toContain("1 agent working");
    expect(row("studio-mac")).toContain("1 project · Codex signed in");
    expect(row("studio-mac")).toContain("2 agents working");
    expect(row("studio-mac")).toContain("35 of 63 GB");
    expect(host.querySelector('[data-machine="studio-mac"] [role="meter"]')?.getAttribute("aria-valuetext")).toBe("41%");
    expect(button("Open This Mac")).toBeTruthy();
    expect(button("Remove")).toBeUndefined();
    expect(text()).toContain("The computers your agents work on.");
    expect(text()).toContain("New agents start on");
  });
  it("keeps the leftovers line and the local settings on this Mac's own page", async () => {
    answer(beat({ machine: "my-laptop", guardian: { mode: "enforcing", leftovers: 2, leftoverBytes: 3 * GiB, stopped24h: 4, named: ["node ×2 (3.0 GiB, demo seat)"] } }));
    await show();
    expect(text()).not.toContain("Health heartbeat");
    await click("Open This Mac");
    expect(text()).toContain("Leftovers: 2 processes using 3.0 GB: node ×2 (3.0 GB, demo seat). 4 stopped in the last day.");
    expect(text()).toContain("Machine label");
    expect(text()).toContain("Health heartbeat");
    expect(text()).toContain("Machine load refresh");
    expect(button("Rename")).toBeUndefined();
  });
  it("shows the local settings in place when the search asks for one", async () => {
    await show("heartbeat");
    expect(text()).toContain("Health heartbeat");
  });
  it("says so when a machine's last numbers are old", async () => {
    rows = [machine]; answer(beat({ ts: Date.now() - 3 * 3_600_000, stale: true }));
    await show();
    expect(row("studio-mac")).toContain("No report for 3 h. These are the last known numbers.");
    expect(row("studio-mac")).toContain("35 of 63 GB");
  });
  describe("a computer with two accounts (#19270)", () => {
    const two: Machine[] = [{ label: "linuxbox", name: "Linux box", ssh: "admin@10.20.30.40" }, { label: "linuxbox-agents", name: "Agents there", ssh: "agents@10.20.30.40" }];
    const inside = (label: string) => page().querySelector(`[data-machine="linuxbox"] [data-account="${label}"]`)?.textContent ?? "";
    beforeEach(() => {
      rows = [...two, machine];
      shows = answers({ linuxbox: ready({ label: "linuxbox", os: "Linux", projects: [{ project: "shop", present: true }] }), "linuxbox-agents": studio({ label: "linuxbox-agents", os: "Linux" }) });
      answer(beat({ machine: "linuxbox", cpuPct: 5, ts: Date.now() - 40_000, seatsOnline: 1 }), beat({ machine: "linuxbox-agents", cpuPct: 60, seatsOnline: 3 }), beat({}));
    });
    it("is one row with one reading, and its accounts inside", async () => {
      await show();
      expect([...page().querySelectorAll("[data-machine]")].map(e => e.getAttribute("data-machine"))).toEqual(["my-laptop", "linuxbox", "studio-mac"]);
      const computer = page().querySelector('[data-machine="linuxbox"]');
      expect(computer?.querySelectorAll("[data-account]")).toHaveLength(2);
      expect(computer?.querySelectorAll("[data-machine-state]")).toHaveLength(1);
      expect([...computer?.querySelectorAll('[role="meter"]') ?? []].map(e => e.getAttribute("aria-valuetext"))).toEqual(["60%"]);
      expect(inside("linuxbox")).toContain("Ready"); expect(inside("linuxbox")).toContain("1 agent working");
      expect(inside("linuxbox-agents")).toContain("Not ready yet");
      // A computer with one account looks as before.
      expect(page().querySelector('[data-machine="studio-mac"] [data-account]')).toBeNull();
    });
    it("opens each account's own page, tests and removes that account, and comes back to its button", async () => {
      await show(); await click("Open Linux box");
      expect(page().querySelector("[data-machine-page]")?.getAttribute("data-machine-page")).toBe("linuxbox");
      await click("Run the test"); expect(streams[0].args).toContain("linuxbox");
      await click("Machines"); expect(document.activeElement?.getAttribute("data-open")).toBe("linuxbox");
      await click("Finish setup Agents there");
      expect(page().querySelector("[data-machine-page]")?.getAttribute("data-machine-page")).toBe("linuxbox-agents");
      await click("Remove"); await click("Remove machine");
      expect(calls).toContainEqual(["machine", "remove", "linuxbox-agents", "--json"]);
      expect(calls).not.toContainEqual(["machine", "remove", "linuxbox", "--json"]);
    });
    it("joins an account that has never reported", async () => {
      answer(beat({ machine: "linuxbox-agents" }), beat({}));
      await show();
      expect(page().querySelectorAll("[data-machine]")).toHaveLength(3);
      expect(inside("linuxbox")).toContain("1 project");
    });
  });
  it("keeps the machines and one line when the hub can't be read", async () => {
    rows = [machine]; capacity = async () => { throw new Error("hub down"); };
    await show();
    expect(row("studio-mac")).toContain("Studio computer");
    expect(text()).toContain("Can't read how the machines are doing: hub down");
  });
});

describe("after a restart of the app", () => {
  const list = [machine, { label: "build", name: "Build server", ssh: "agents@build" }, { label: "office", name: "Office computer", ssh: "agents@office" }];
  const shownAsDrawn = () => {
    rows = list;
    shows = answers({
      "studio-mac": studio(),
      build: ready({ label: "build", os: "Linux", projects: Array.from({ length: 6 }, (_, at) => ({ project: `p${at}`, present: true })), agents: [{ id: "claude", installed: true, signedIn: true }, { id: "codex", installed: true, signedIn: true }, { id: "kimi", installed: true, signedIn: true }] }),
      office: studio({ label: "office", answering: false, reason: "SSH timed out", os: null, memory: null, agents: [], missing: [], projects: ["a", "b", "c", "d"].map(name => ({ project: name, present: null })) }),
    });
    capacity = async () => ({ ts: Date.now(), budgets: { providers: [] }, machines: [{ machine: "office", cpuPct: 1, memUsed: 1, memTotal: GiB, ts: Date.now() - 2 * 3_600_000, stale: true, seatsOnline: 0 }] });
  };
  it("shows each machine's real state from machine show with nothing stored", async () => {
    shownAsDrawn(); await show();
    expect(row("studio-mac")).toContain("Not ready yet");
    expect(row("studio-mac")).toContain("No projects on it yet · Codex signed in");
    expect(row("studio-mac")).toContain("Agents can't start here until it has a project.");
    expect(button("Finish setup Studio computer").textContent).toBe("Finish setup");
    expect(row("build")).toContain("Ready");
    expect(row("build")).toContain("6 projects · Claude, Codex and Kimi signed in");
    expect(row("office")).toContain("Not answering");
    expect(row("office")).toContain("4 projects · last heard from 2 hours ago");
    expect(row("office")).toContain("It may be switched off.");
    expect(onboarding.snapshot()).toEqual([]);
  });
  it("shows the machine's page as drawn", async () => {
    rows = [machine]; shows = answers({ "studio-mac": studio() });
    await openMachine();
    expect(host.querySelector("h1")?.textContent).toBe("Studio computer");
    expect(text()).toContain("macOS, 32 GB.");
    expect(text()).toContain("One thing is left: add a project");
    expect(text()).toContain("Codex is signed in, so it can start right after that. Sign in Claude and Kimi only if you want them here.");
    expect(text()).toContain("No projects yet");
    expect(text()).toContain("Sign in when you want to use Claude on this machine.");
    expect(text()).toContain("Checked a minute ago.");
    expect(text()).toContain("Version 0.18.273. Your Mac has 0.18.274.");
    expect(text()).toContain("It makes one small commit on its own branch and stops. Add a project first.");
    expect(button("Run the test").disabled).toBe(true);
    expect(text()).toContain("You also get a line that cleans up on the other computer.");
  });
  it("finishes a setup that stopped halfway from the machine's page", async () => {
    rows = [machine]; shows = answers({ "studio-mac": studio({ projects: [{ project: "website", present: false }], missing: ["tools"], heartbeat: "ok" }) });
    await openMachine();
    expect(text()).toContain("One thing is left: finish setup");
    await click("Finish setup");
    expect(streams[0].args).toEqual(["setup", "studio-mac", "--project", "website"]);
    expect(text()).toContain("Setting up");
    shows = answers({ "studio-mac": ready() });
    await emit(0, { id: "check", state: "ok" }, { ok: true, label: "studio-mac" }); await streams[0].finish();
    expect(shownCalls("studio-mac")).toBe(2);
    expect(text()).not.toContain("One thing is left");
    expect(text()).toContain("Copied. Agents can work on it.");
  });
  it("says a project is not checked when the machine's Trantor is too old to say", async () => {
    rows = [machine]; shows = answers({ "studio-mac": ready({ projects: [{ project: "website", present: null }] }) });
    await openMachine();
    expect(project("website")).toContain("Not checked, update Trantor there");
  });
  it("starts the test agent from a machine that has no flow left", async () => {
    rows = [machine]; shows = answers({ "studio-mac": ready() });
    await openMachine();
    await click("Run the test");
    expect(streams[0].args).toEqual(["test", "studio-mac", "--project", "website", "--agent", "codex"]);
    await emit(0, { id: "test", state: "working" });
    expect(text()).toContain("The test agent is making a commit…");
    await emit(0, { ok: true, stopped: true, commit: "a".repeat(40), branch: "seat/test" }); await streams[0].finish();
    expect(text()).toContain("made a commit on its own branch and was stopped. Commit aaaaaaaaaaaa");
    expect(shownCalls("studio-mac")).toBe(2);
  });
});

describe("a slow or silent machine", () => {
  it("never holds back the others", async () => {
    rows = [machine, { label: "slow", name: "Slow computer", ssh: "agents@slow" }];
    shows = answers({ slow: () => new Promise<string>(() => {}) });
    await show();
    expect(row("studio-mac")).toContain("Ready");
    expect(row("slow")).toContain("Checking this machine…");
    expect(shownCalls("slow")).toBe(1);
  });
  it("says it isn't answering on its page and offers Check again and Remove", async () => {
    rows = [machine]; shows = answers({ "studio-mac": studio({ answering: false, reason: "SSH timed out", os: null, memory: null, agents: [], missing: [], projects: [{ project: "website", present: null }] }) });
    await openMachine();
    expect(text()).toContain("This machine isn't answering");
    expect(text()).toContain("It may be switched off. SSH timed out");
    expect(project("website")).toContain("Can't check while it isn't answering.");
    expect(button("Remove")).toBeTruthy();
    expect(button("Run the test")).toBeUndefined();
    await click("Check again");
    expect(shownCalls("studio-mac")).toBe(2);
  });
  it("shows why a check failed and reads it again", async () => {
    rows = [machine]; shows = answers({ "studio-mac": async () => JSON.stringify({ ok: false, reason: "Update the CLI first." }) });
    await show();
    expect(row("studio-mac")).toContain("Couldn't check this machine: Update the CLI first.");
    shows = answers({ "studio-mac": ready() });
    await click("Check Studio computer again");
    expect(row("studio-mac")).toContain("Ready");
  });
});

describe("adding projects to a machine", () => {
  const projects: KnownProject[] = [
    { project: "new-sketch", bytes: MiB, copy: "no-commit" }, { project: "notes", bytes: 12 * MiB, copy: "ok" },
    { project: "old-ideas", bytes: MiB, copy: "no-folder" }, { project: "photo-archive", bytes: 1.2 * GiB, copy: "ok" },
    { project: "shop", bytes: 210 * MiB, copy: "ok" }, { project: "there-already", bytes: MiB, copy: "ok", there: true },
    { project: "website", bytes: 38 * MiB, copy: "ok" },
  ];
  async function openDialog() {
    rows = [machine]; shows = answers({ "studio-mac": studio() }); known = projects;
    localStorage.setItem("trantor.v2.rail.open", JSON.stringify(["website", "shop"]));
    await openMachine();
    await click("Add projects");
  }
  const box = (name: string) => page().querySelector<HTMLInputElement>(`[data-choice="${name}"] input`)!;
  const tick = async (name: string) => { await act(async () => box(name).click()); };

  it("offers what can be copied, says why the rest can't, and leaves out what is there", async () => {
    await openDialog();
    expect(calls).toContainEqual(["machine", "projects", "--for", "studio-mac", "--json"]);
    expect([...page().querySelectorAll("[data-choice]")].map(item => item.getAttribute("data-choice"))).toEqual(["website", "shop", "notes", "photo-archive", "new-sketch", "old-ideas"]);
    expect(text()).toContain("Open now · 38 MB");
    expect(text()).toContain("1.2 GB, this one takes a while");
    expect(text()).toContain("Can't be copied: it has no folder on this Mac");
    expect(text()).toContain("Can't be copied yet: it has no commit");
    expect(box("old-ideas").disabled).toBe(true);
    await click("Select all 4");
    expect(text()).toContain("4 projects, 1.5 GB");
    await tick("photo-archive");
    expect(text()).toContain("3 projects, 260 MB");
    input("Find a project", "not");
    expect([...page().querySelectorAll("[data-choice]")].map(item => item.getAttribute("data-choice"))).toEqual(["notes"]);
    expect(button("Add 3 projects")).toBeTruthy();
  });
  it("copies each one, keeps a failure with its reason, and tries only that one again", async () => {
    await openDialog();
    await tick("website"); await tick("shop"); await tick("notes");
    await click("Add 3 projects");
    expect(streams[0].args).toEqual(["add-projects", "studio-mac", "--project", "website", "--project", "shop", "--project", "notes"]);
    expect(page().querySelector('[role="dialog"]')).toBeNull();
    expect(text()).toContain("Setting up");
    await emit(0, { id: "projects", project: "website", state: "running", at: 1, of: 3 }, { id: "projects", project: "website", state: "ok", at: 1, of: 3 },
      { id: "projects", project: "shop", state: "failed", at: 2, of: 3, reason: "the connection dropped" }, { id: "projects", project: "notes", state: "running", at: 3, of: 3 });
    expect(text()).toContain("Copying 3 of 3");
    expect(project("website")).toContain("Copied. Agents can work on it.");
    expect(project("shop")).toContain("Not copied: the connection dropped.");
    expect(project("notes")).toContain("Copying now, 12 MB. You can close this page.");
    // One copied project can be picked for the test, but the test waits for the copying to end.
    expect(text()).not.toContain("Add a project first.");
    expect(page().querySelector('select[aria-label="Project for the test"]')?.textContent).toBe("website");
    expect(button("Run the test").disabled).toBe(true);
    expect(button("Sign in to Claude").disabled).toBe(false);
    expect(button("Add projects").disabled).toBe(false);
    expect(button("Try shop again")).toBeTruthy();
    shows = answers({ "studio-mac": ready({ projects: [{ project: "website", present: true }, { project: "notes", present: true }] }) });
    await emit(0, { id: "projects", project: "notes", state: "ok", at: 3, of: 3 }, { id: "check", state: "ok" }, { ok: true, label: "studio-mac", failed: ["shop"] });
    await streams[0].finish();
    expect(shownCalls("studio-mac")).toBe(2);
    expect(project("shop")).toContain("Not copied: the connection dropped.");
    await click("Try shop again");
    expect(streams[1].args).toEqual(["add-projects", "studio-mac", "--project", "shop"]);
    expect(project("shop")).toContain("Waiting to be copied.");
    expect(project("website")).toContain("Copied.");
    await emit(1, { id: "projects", project: "shop", state: "ok", at: 1, of: 1 }, { ok: true, label: "studio-mac", failed: [] });
    await streams[1].finish();
    expect(project("shop")).toContain("Copied. Agents can work on it.");
  });
  it("queues a second try behind the copy that is running", async () => {
    await openDialog();
    await tick("website"); await tick("notes"); await click("Add 2 projects");
    await emit(0, { id: "projects", project: "website", state: "failed", at: 1, of: 2, reason: "the disk is full" }, { id: "projects", project: "notes", state: "running", at: 2, of: 2 });
    await click("Try website again");
    expect(streams).toHaveLength(1);
    expect(project("website")).toContain("Waiting to be copied.");
    await emit(0, { id: "projects", project: "notes", state: "ok", at: 2, of: 2 }, { ok: true, label: "studio-mac", failed: ["website"] });
    await streams[0].finish();
    expect(streams[1].args).toEqual(["add-projects", "studio-mac", "--project", "website"]);
    expect(project("website")).toContain("Waiting to be copied.");
    expect(project("notes")).toContain("Copied.");
  });
  it("shows a failed later step after the queued copy, and does not call the machine ready", async () => {
    await openDialog();
    await tick("website"); await click("Add 1 project");
    shows = answers({ "studio-mac": ready() });
    await click("Add projects"); await tick("notes"); await click("Add 1 project");
    await emit(0, { id: "projects", project: "website", state: "ok", at: 1, of: 1 }, { id: "enroll", state: "failed", reason: "The owner did not authorize this account." }, { ok: false, label: "studio-mac", failed: [] });
    await streams[0].drop("The task did not finish.");
    expect(text()).toContain("The owner did not authorize this account.");
    await emit(1, { id: "projects", project: "notes", state: "ok", at: 1, of: 1 }, { ok: true, label: "studio-mac", failed: [] });
    await streams[1].finish();
    expect(text()).toContain("The owner did not authorize this account.");
    expect(text()).toContain("One thing is left: finish setup");
    expect(text()).toContain("Not ready yet");
    expect(project("website")).toContain("Copied. Setup is not finished.");
    await click("Machines");
    expect(row("studio-mac")).toContain("Not ready yet");
    expect(row("studio-mac")).toContain("Agents can't start here until setup is finished.");
    await click("Finish setup Studio computer");
    await click("Finish setup");
    expect(streams[2].args.slice(0, 2)).toEqual(["setup", "studio-mac"]);
    expect(streams[2].args).toContain("website");
    await emit(2, { ok: true, label: "studio-mac" }); await streams[2].finish();
    expect(text()).not.toContain("The owner did not authorize this account.");
    expect(project("website")).toContain("Copied. Agents can work on it.");
  });
  it("shows a project that was there as on the machine, and gives no second try for the rest", async () => {
    await openDialog();
    await tick("website"); await tick("notes"); await tick("shop"); await click("Add 3 projects");
    shows = answers({ "studio-mac": ready() });
    await emit(0, { id: "projects", project: "website", state: "skipped", at: 1, of: 3, reason: "already on the machine" },
      { id: "projects", project: "shop", state: "skipped", at: 2, of: 3, reason: "has no folder on this computer" },
      { id: "projects", project: "notes", state: "skipped", at: 3, of: 3, reason: "has no commit yet" },
      { ok: true, label: "studio-mac", failed: [] });
    await streams[0].finish();
    expect(project("website")).toContain("Copied. Agents can work on it.");
    expect(project("shop")).toContain("Not copied: it has no folder on this computer.");
    expect(project("notes")).toContain("Not copied: it has no commit yet.");
    for (const name of ["website", "shop", "notes"]) expect(button(`Try ${name} again`), name).toBeUndefined();
  });
  it("says once why nothing could be added, and offers the update", async () => {
    await openDialog();
    shows = answers({ "studio-mac": studio() });
    await tick("website"); await tick("notes"); await click("Add 2 projects");
    await emit(0, { ok: false, reason: "Update Trantor on that machine first, then add projects." });
    await streams[0].drop("The task did not finish.");
    expect(text().split("Update Trantor on that machine first, then add projects.")).toHaveLength(2);
    expect(text()).toContain("No projects were added");
    expect(project("website")).toBe("");
    await click("Update");
    expect(streams[1].args).toEqual(["update", "studio-mac"]);
    expect(text()).not.toContain("No projects were added");
  });
  it("offers a project the machine could not be asked about", async () => {
    rows = [machine]; shows = answers({ "studio-mac": studio() }); known = [{ project: "notes", bytes: MiB, copy: "ok", there: null }];
    await openMachine(); await click("Add projects");
    expect(box("notes").disabled).toBe(false);
  });
  it("goes on when the page is closed and shows where it is when opened again", async () => {
    await openDialog();
    await tick("website"); await click("Add 1 project");
    await click("Machines");
    expect(row("studio-mac")).toContain("Setting up");
    await restart();
    await emit(0, { id: "projects", project: "website", state: "running", at: 1, of: 1 });
    expect(row("studio-mac")).toContain("Copying 1 of 1");
    await click("Open Studio computer");
    expect(project("website")).toContain("Copying now");
    await streams[0].drop("The connection was lost.");
    expect(project("website")).toContain("Not copied: The connection was lost.");
    expect(button("Try website again")).toBeTruthy();
  });
});

describe("rename and update", () => {
  it("renames without touching the label", async () => {
    rows = [machine]; await openMachine();
    await click("Rename");
    expect(document.activeElement).toBe(field("Machine name"));
    expect(field("Machine name").value).toBe("Studio computer");
    input("Machine name", "  Attic computer ");
    await click("Save");
    expect(calls).toContainEqual(["machine", "rename", "studio-mac", "--name", "Attic computer", "--json"]);
    expect(host.querySelector("h1")?.textContent).toBe("Attic computer");
    expect(host.querySelector('[data-machine-page="studio-mac"]')).toBeTruthy();
  });
  it("keeps the dialog open with the reason when a rename fails", async () => {
    rows = [machine]; await openMachine();
    await click("Rename"); input("Machine name", "Attic computer"); failure = "The config could not be saved.";
    await click("Save");
    expect(page().querySelector('[role="dialog"]')?.textContent).toContain("The config could not be saved.");
  });
  it("updates Trantor there, then reads the machine again", async () => {
    rows = [machine]; shows = answers({ "studio-mac": ready({ trantor: { version: "0.18.273", local: "0.18.274" } }) });
    await openMachine();
    await click("Update");
    expect(streams[0].args).toEqual(["update", "studio-mac"]);
    await emit(0, { id: "trantor", state: "running" });
    expect(text()).toContain("Trantor is working.");
    shows = answers({ "studio-mac": ready() });
    await emit(0, { id: "trantor", state: "ok" }, { ok: true, label: "studio-mac" }); await streams[0].finish();
    expect(text()).toContain("Version 0.18.274, the same as your Mac.");
    expect(button("Update")).toBeUndefined();
  });
  it("says why an update did not work", async () => {
    rows = [machine]; shows = answers({ "studio-mac": ready({ trantor: { version: "0.18.273", local: "0.18.274" } }) });
    await openMachine(); await click("Update");
    await emit(0, { id: "trantor", state: "failed", reason: "The disk is full." }, { ok: false, label: "studio-mac" }); await streams[0].finish();
    expect(text()).toContain("Not updated: The disk is full.");
    expect(button("Update")).toBeTruthy();
  });
});

describe("keyboard and focus", () => {
  it("puts focus on the page heading and gives it back to the button that opened it", async () => {
    rows = [machine]; await show();
    button("Open Studio computer").focus();
    await click("Open Studio computer");
    expect(document.activeElement).toBe(host.querySelector("h1"));
    await click("Machines");
    expect(document.activeElement).toBe(button("Open Studio computer"));
  });
  it("puts focus in the Add projects search and gives it back on Escape", async () => {
    rows = [machine]; shows = answers({ "studio-mac": ready() }); known = [{ project: "notes", bytes: MiB, copy: "ok" }];
    await openMachine();
    button("Add projects").focus();
    await click("Add projects");
    expect(document.activeElement).toBe(field("Find a project"));
    await escape(); await flush();
    expect(page().querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(button("Add projects"));
  });
});

function crew(): Crew {
  return { available: [{ id: "codex", label: "Codex", launch: "codex", cli: "codex", installed: true, enabled: true, isDefault: false, homepage: "", install: "" }], notice: null, busy: false, start: vi.fn(async () => {}), stop: async () => {}, stopHelper: async () => {}, swap: vi.fn(async () => {}), dismiss: () => {}, placements: () => machineApi.placements("trantor") };
}
it("offers only healthy routed machines for adding a seat and passes its ID", async () => {
  rows = [{ ...machine, available: true }, { label: "offline", name: "Office laptop", ssh: "laptop", available: false, reason: "SSH timed out" }];
  const controls = crew();
  await act(async () => root.render(<SeatPicker crew={controls} trigger={props => <button {...props}>Start seat</button>} />));
  await click("Start seat"); await click("Machine: default");
  expect(button("Office laptop").getAttribute("aria-disabled")).toBe("true");
  await click("Studio computer"); await click("Codex");
  expect(controls.start).toHaveBeenCalledWith("codex", "studio-mac", "medium");
  await crewApi.action("trantor", "up", "codex", undefined, "studio-mac");
  expect(calls).toContainEqual(["up", "codex", "--json", "--machine", "studio-mac"]);
});
it("swap shows its machine fixed and sends no placement override", async () => {
  const controls = crew();
  const [seat] = seatViews([{ key: "kimi-1:trantor", label: "kimi-1", agent: "kimi-1", brand: "kimi", session: "kimi-1:trantor", online: true, machine: "studio-mac", isOrchestrator: false }], [], [], [], "my-laptop");
  const swap = seatMenuItems(seat, controls, label => label === "studio-mac" ? "Studio computer" : label)[0];
  expect(swap.sub?.heading).toContain("stays on Studio computer");
  swap.sub!.items[0].sub!.items[0].onPick!();
  expect(controls.swap).toHaveBeenCalledWith("kimi-1", "codex");
});

describe("stopping from the page", () => {
  const ended = "Stopped. You can try again when you are ready.";
  it("stops copying, says which were stopped and offers them again", async () => {
    rows = [machine]; shows = answers({ "studio-mac": studio() });
    known = [{ project: "website", bytes: MiB, copy: "ok" }, { project: "notes", bytes: MiB, copy: "ok" }];
    await openMachine(); await click("Add projects"); await click("Select all 2"); await click("Add 2 projects");
    await emit(0, { id: "projects", project: "notes", state: "ok", at: 1, of: 2 }, { id: "projects", project: "website", state: "running", at: 2, of: 2 });
    await click("Stop copying");
    expect(streams[0].cancels).toBe(1);
    await streams[0].drop(ended);
    expect(project("website")).toContain("Stopped.");
    expect(button("Try website again")).toBeTruthy();
    expect(project("notes")).toContain("Copied. Setup is not finished.");
    expect(button("Stop copying")).toBeUndefined();
    expect(button("Finish setup")).toBeTruthy();
    // The one copy is not enrolled, so a test in it could only fail.
    expect(text()).toContain("Finish setup first.");
    expect(button("Run the test").disabled).toBe(true);
  });
  it("stops an update", async () => {
    rows = [machine]; shows = answers({ "studio-mac": ready({ trantor: { version: "0.18.273", local: "0.18.274" } }) });
    await openMachine(); await click("Update"); await click("Stop update");
    expect(streams[0].cancels).toBe(1);
    await streams[0].drop(ended);
    expect(text()).toContain("Update stopped.");
    expect(button("Update")).toBeTruthy();
  });
  it("stops finishing setup", async () => {
    rows = [machine]; shows = answers({ "studio-mac": studio({ projects: [{ project: "website", present: true }], missing: ["tools"] }) });
    await openMachine(); await click("Finish setup"); await click("Stop setup");
    expect(streams[0].cancels).toBe(1);
    await streams[0].drop(ended);
    expect(text()).toContain("One thing is left: finish setup");
    expect(button("Stop setup")).toBeUndefined();
  });
  it("stops the test agent", async () => {
    rows = [machine]; shows = answers({ "studio-mac": ready() });
    await openMachine(); await click("Run the test"); await click("Stop the test");
    expect(streams[0].cancels).toBe(1);
    expect(text()).toContain("Stopping the test agent…");
    await streams[0].drop(ended);
    expect(text()).toContain("Stopped.");
    expect(button("Stop the test")).toBeUndefined();
    expect(button("Run the test").disabled).toBe(false);
  });
});

describe("sizes that are not known", () => {
  async function open(list: KnownProject[]) {
    rows = [machine]; shows = answers({ "studio-mac": studio() }); known = list;
    await openMachine(); await click("Add projects");
  }
  it("says so for the project and makes the total a lower bound", async () => {
    await open([{ project: "notes", bytes: null, copy: "ok" }, { project: "website", bytes: 38 * MiB, copy: "ok" }, { project: "old-ideas", bytes: null, copy: "no-folder" }]);
    expect(page().querySelector('[data-choice="notes"]')?.textContent).toBe("notessize not known");
    expect(text()).not.toContain("1 MB");
    await click("Select all 2");
    expect(text()).toContain("2 projects, at least 38 MB");
    await click("Add 2 projects");
    await emit(0, { id: "projects", project: "notes", state: "running", at: 1, of: 2 });
    expect(project("notes")).toContain("Copying now, size not known. You can close this page.");
  });
  it("gives no number when none of the chosen ones has a size", async () => {
    await open([{ project: "notes", bytes: null, copy: "ok" }]);
    await click("Select all 1");
    expect(text()).toContain("1 project, size not known");
    expect(text()).not.toContain("at least");
  });
});

describe("a machine saved by hand", () => {
  const byHand = () => studio({ managed: false, projects: [{ project: "website", present: false }], missing: ["tools", "project", "signin"], trantor: { version: "0.18.273", local: "0.18.274" },
    agents: [{ id: "claude", installed: true, signedIn: false }, { id: "codex", installed: false, signedIn: null }, { id: "kimi", installed: true, signedIn: null }] });
  const line = "This machine was added by hand. Add it again with Add a machine to manage it here.";
  it("offers none of what only a joined machine can do, and says why once", async () => {
    rows = [machine]; shows = answers({ "studio-mac": byHand() });
    await show();
    expect(button("Finish setup Studio computer")).toBeUndefined();
    await click("Open Studio computer");
    expect(text().split(line)).toHaveLength(2);
    for (const name of ["Add projects", "Update", "Sign in to Claude", "Sign in to Kimi", "Finish setup", "Try website again"]) expect(button(name), name).toBeUndefined();
    expect(text()).not.toContain("thing is left");
    expect(text()).not.toContain("things are left");
    expect(text()).not.toContain("Sign in when you want");
    expect(text()).not.toContain("Finish setup to use");
    for (const name of ["Rename", "Check again", "Remove"]) expect(button(name), name).toBeTruthy();
  });
  it("opens Add a machine from that line", async () => {
    rows = [machine]; shows = answers({ "studio-mac": byHand() });
    await show(); await click("Open Studio computer"); await click("Add a machine");
    expect(page().querySelector('[role="dialog"]')?.textContent).toContain("Pick a computer");
  });
  it("treats a machine that says nothing about it as joined", async () => {
    rows = [machine]; shows = answers({ "studio-mac": studio() });
    await openMachine();
    expect(text()).not.toContain(line);
    expect(button("Add projects")).toBeTruthy();
  });
});
it("shows missing Git once at the top with the command to copy", async () => {
  rows = [machine];
  const reason = "Git is missing on this Mac. On that Mac, open Terminal, run xcode-select --install and click Install. Then try again.";
  shows = answers({ "studio-mac": studio({ missing: ["git", "project"], reason, gitInstall: "xcode-select --install" }) });
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await openMachine();
  expect(text().split(reason)).toHaveLength(2);
  expect(page().querySelector('[data-missing]')?.textContent).toContain("Git needs to be installed");
  await click("Copy command");
  expect(copy).toHaveBeenCalledWith("xcode-select --install");
});
