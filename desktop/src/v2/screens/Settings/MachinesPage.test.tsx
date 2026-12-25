// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { MachinesPage } from "./MachinesPage";
import { SeatPicker } from "../Agents/SeatPicker";
import { MachineName } from "../../../features/machines/MachineName";
import { machineApi, type Machine } from "../../../features/machines/api";
import { crewApi } from "../../../features/workspace/crewControlApi";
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
let sshConfigHost: string | undefined;
const machine = { label: "Office-Mac", name: "Julian's Studio", ssh: "julian@studio", versions: "node 22 · trantor 0.18.175 · herdr 1" };
const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(element => element.textContent === name)!;
const click = async (name: string) => { expect(button(name), name).toBeTruthy(); await act(async () => button(name).click()); await flush(); };
function input(label: string, value: string) {
  const field = [...host.querySelectorAll<HTMLLabelElement>("label")].find(element => element.textContent?.includes(label));
  // SAFETY: this label is rendered by Input, whose htmlFor points to its HTML input.
  const element = document.getElementById(field!.htmlFor) as HTMLInputElement;
  act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); });
}
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  calls = []; rows = []; failure = ""; sshConfigHost = undefined;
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
    if (args[1] === "remove") { rows = []; return JSON.stringify({ ok: true }); }
    throw new Error(`Unexpected command ${args.join(" ")}`);
  });
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });

async function openAdd() {
  await act(async () => root.render(<MachinesPage project="demo" projects={["demo"]} />)); await flush();
  await click("Add a machine"); await click("Choose a device");
  expect(button("laptop · linux").getAttribute("aria-disabled")).toBe("true");
  await click("studio · macOS"); input("Machine name", "Julian's Studio"); input("SSH destination", "julian@studio");
}

describe("machine setup", () => {
  it("discovers the tailnet and passes the operator's exact name and SSH route to the CLI", async () => {
    await openAdd(); await click("Check and add");
    expect(calls).toContainEqual(["machine", "add", "--name", "Julian's Studio", "--ssh", "julian@studio", "--device", "device-1", "--json"]);
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(host.textContent).toContain("Julian's Studio");
    expect(host.textContent).toContain("julian@studio");
  });
  it("defaults to the Tailscale IPv4 and keeps DNS available", async () => {
    await act(async () => root.render(<MachinesPage project="demo" projects={["demo"]} />)); await flush();
    await click("Add a machine"); await click("Choose a device"); await click("studio · macOS");
    const destination = () => [...host.querySelectorAll<HTMLInputElement>("input")].find(field => field.value === "192.0.2.45" || field.value === "studio.tail.test")?.value;
    expect(destination()).toBe("192.0.2.45");
    await click("Use DNS name (studio.tail.test)"); expect(destination()).toBe("studio.tail.test");
    await click("Use Tailscale IP"); expect(destination()).toBe("192.0.2.45");
    input("Machine name", "Mini"); await click("Check and add");
    expect(calls).toContainEqual(["machine", "add", "--name", "Mini", "--ssh", "192.0.2.45", "--device", "device-1", "--json"]);
  });
  it("prefers the matching SSH config alias and keeps IP and DNS alternatives", async () => {
    sshConfigHost = "studio-mini";
    await act(async () => root.render(<MachinesPage project="demo" projects={["demo"]} />)); await flush();
    await click("Add a machine"); await click("Choose a device"); await click("studio · macOS");
    expect(host.textContent).toContain("Using Host studio-mini from your SSH config");
    expect([...host.querySelectorAll("input")].some(field => field.value === "studio-mini")).toBe(true);
    await click("Use Tailscale IP");
    expect(host.textContent).not.toContain("Using Host studio-mini");
    await click("Use DNS name (studio.tail.test)");
    await click("Use SSH config Host (studio-mini)");
    input("Machine name", "Mini"); await click("Check and add");
    expect(calls).toContainEqual(["machine", "add", "--name", "Mini", "--ssh", "studio-mini", "--device", "device-1", "--json"]);
  });
  it("retains inputs and exposes probe failures for retry without inventing success", async () => {
    await openAdd(); failure = "SSH permission denied"; await click("Check and add");
    expect(host.querySelector('[role="dialog"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain(failure);
    expect(rows).toEqual([]);
    failure = ""; await click("Check and add"); expect(rows[0].name).toBe("Julian's Studio");
  });
  it("requires confirmation to remove and never asks the crew to stop", async () => {
    rows = [machine]; await act(async () => root.render(<MachinesPage project="demo" projects={["demo"]} />)); await flush();
    await click("Remove Julian's Studio");
    expect(calls.some(args => args[1] === "remove")).toBe(false);
    await click("Cancel"); expect(rows).toHaveLength(1);
    await click("Remove Julian's Studio"); await click("Remove machine");
    expect(calls).toContainEqual(["machine", "remove", "Office-Mac", "--json"]);
    expect(calls.some(args => args[0] === "down")).toBe(false);
    expect(rows).toEqual([]);
  });
  it("shows the saved operator name for a seat location without changing its route ID", async () => {
    rows = [machine]; await act(async () => root.render(<MachineName label="Office-Mac" />)); await flush();
    expect(host.textContent).toBe("Julian's Studio");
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
  await click("Julian's Studio"); await click("Codex");
  expect(controls.start).toHaveBeenCalledWith("codex", "Office-Mac", "medium");
  await crewApi.action("trantor", "up", "codex", undefined, "Office-Mac");
  expect(calls).toContainEqual(["up", "codex", "--json", "--machine", "Office-Mac"]);
});
it("swap shows its machine fixed and sends no placement override", async () => {
  const controls = crew();
  const [seat] = seatViews([{ key: "kimi-1:trantor", label: "kimi-1", agent: "kimi-1", brand: "kimi", session: "kimi-1:trantor", online: true, machine: "Office-Mac", isOrchestrator: false }], [], [], [], "my-laptop");
  const swap = seatMenuItems(seat, controls, label => label === "Office-Mac" ? "Julian's Studio" : label)[0];
  expect(swap.sub?.heading).toContain("stays on Julian's Studio");
  swap.sub!.items[0].sub!.items[0].onPick!();
  expect(controls.swap).toHaveBeenCalledWith("kimi-1", "codex");
});
