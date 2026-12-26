// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { onboardingStore } from "../../../features/machines/onboardingStore";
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
let host: HTMLDivElement;
let root: Root;
let calls: string[][];
let rows: Machine[];
let failure: string;
let removal: MachineRemoval;
let sshConfigHost: string | undefined;
let capacity: () => Promise<SwitchCapacityReport>;
const client = { capacity: () => capacity() };
const machine = { label: "studio-mac", name: "Studio computer", ssh: "worker@studio", versions: "node 22 · trantor 0.18.175 · herdr 1" };
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(element => element.textContent === name || element.getAttribute("aria-label") === name)!;
const click = async (name: string) => { expect(button(name), name).toBeTruthy(); await act(async () => button(name).click()); await flush(); };
function input(label: string, value: string) {
  const field = [...host.querySelectorAll<HTMLLabelElement>("label")].find(element => element.textContent?.includes(label));
  // SAFETY: this label is rendered by Input, whose htmlFor points to its HTML input.
  const element = document.getElementById(field!.htmlFor) as HTMLInputElement;
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); });
}
beforeEach(() => {
  stubMemoryStorage();
  removal = {};
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  calls = []; rows = []; failure = ""; capacity = async () => ({ ts: Date.now(), budgets: { providers: [] }, machines: [] }); sshConfigHost = undefined;
  mockIPC((command, payload) => {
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
    if (args[1] === "add") { if (failure) return JSON.stringify({ ok: false, reason: failure }); rows = [{ ...machine, name: args[3], ssh: args[5] }]; return JSON.stringify({ ok: true, ...rows[0] }); }
    if (args[1] === "remove") { if (failure) return JSON.stringify({ ok: false, reason: failure }); rows = []; return JSON.stringify({ ok: true, ...removal }); }
    throw new Error(`Unexpected command ${args.join(" ")}`);
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function openAdd() {
  await act(async () => root.render(<MachinesPage client={client} project="demo" projects={["demo"]} />)); await flush();
  await click("Add a machine");
  expect(button("laptop").disabled).toBe(true);
  await click("studio"); input("Machine name", "Studio computer");
}

describe("machine setup", () => {
  it("discovers the tailnet and starts the invitation with the chosen name and projects", async () => {
    const invite = vi.spyOn(onboardingStore, "invite").mockResolvedValue(undefined);
    await openAdd(); await click("Get the line");
    expect(invite).toHaveBeenCalledWith({ device: "device-1", name: "Studio computer", projects: ["demo"] });
    expect(calls.some(args => args[1] === "add")).toBe(false);
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
  });
  it("prefills the device name and leaves SSH setup to the invitation", async () => {
    sshConfigHost = "studio-alias";
    await act(async () => root.render(<MachinesPage client={client} project="demo" projects={["demo"]} />)); await flush();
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
    rows = [machine]; await act(async () => root.render(<MachinesPage client={client} project="demo" projects={["demo"]} />)); await flush();
    await click("Remove Studio computer");
    expect(calls.some(args => args[1] === "remove")).toBe(false);
    await click("Cancel"); expect(rows).toHaveLength(1);
    await click("Remove Studio computer"); await click("Remove machine");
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
  await act(async () => root.render(<MachinesPage client={client} project="demo" projects={["demo"]} />)); await flush();
  await click("Remove Studio computer"); await click("Remove machine");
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
    expect(calls.every(args => args[0] === "machine" && ["list", "remove"].includes(args[1]))).toBe(true);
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
  const GiB = 1024 ** 3;
  const beat = (over: Partial<CapacityMachine>): CapacityMachine => ({ machine: "studio-mac", cpuPct: 41, memUsed: 35 * GiB, memTotal: 63 * GiB, ts: Date.now() - 5000, stale: false, seatsOnline: 2, ...over });
  const answer = (...machines: CapacityMachine[]) => { capacity = async () => ({ ts: Date.now(), budgets: { providers: [] }, machines }); };
  const card = (label: string) => host.querySelector(`[data-machine="${label}"]`)?.textContent ?? "";
  const show = async () => { await act(async () => root.render(<MachinesPage client={client} project="demo" projects={["demo"]} />)); await flush(); };

  it("shows memory, load, seats and leftovers for this machine and an added one", async () => {
    rows = [machine];
    answer(beat({ guardian: { mode: "enforcing", leftovers: 2, leftoverBytes: 3 * GiB, stopped24h: 4, named: ["node ×2 (3.0 GiB, demo seat)"] } }),
      beat({ machine: "my-laptop", cpuPct: 120, seatsOnline: 1, guardian: { mode: "off" } }));
    await show();
    expect(card("studio-mac")).toContain("Memory 35 of 63 GB · 2 seats online");
    expect(card("studio-mac")).toContain("Leftovers: 2 processes using 3.0 GB: node ×2 (3.0 GB, demo seat). 4 stopped in the last day.");
    expect(host.querySelector('[data-machine="studio-mac"] [role="meter"]')?.getAttribute("aria-valuetext")).toBe("41%");
    expect(card("my-laptop")).toContain("This machine");
    expect(card("my-laptop")).toContain("Leftovers: not watched");
    expect(button("Remove This machine")).toBeUndefined();
  });
  it("says how long a machine has been silent and keeps its last numbers", async () => {
    rows = [machine]; answer(beat({ ts: Date.now() - 3 * 3_600_000, stale: true }));
    await show();
    expect(card("studio-mac")).toContain("No report for 3 h. These are the last known numbers.");
    expect(card("studio-mac")).toContain("Memory 35 of 63 GB");
  });
  it("keeps the machines and one line when the hub can't be read", async () => {
    rows = [machine]; capacity = async () => { throw new Error("hub down"); };
    await show();
    expect(card("studio-mac")).toContain("Studio computer");
    expect(card("studio-mac")).not.toContain("Leftovers");
    expect(host.textContent).toContain("Can't read how the machines are doing: hub down");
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
