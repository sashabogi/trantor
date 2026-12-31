// @vitest-environment happy-dom
// #13994: nav search filters sections and rows; dial dependencies hold; a dial change takes classic's CLI path.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { AutonomyPage } from "./AutonomyPage";
import { AppearanceRows, GeneralPage, NotificationsPage, UpdateRow } from "./GeneralPages";
import { APPEARANCE_STORAGE_KEY, getAppearance } from "../../ui/appearance";
import { SourceControlPage } from "./SourceControlPage";
import { POLICY_DEFAULTS, type PolicyOverrides } from "../../gitPolicy";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { SettingsNav } from "./SettingsNav";
import { filterSections, SECTIONS } from "./sections";
import { dialBlockedBy, resetPlan, type AutonomyState, type Resolved } from "./autonomyModel";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const base: Resolved = { harness: "prompt", commit: true, push: false, baton: "ask" };
const stateOf = (r: Partial<Resolved>, overridden: string[] = []): AutonomyState =>
  ({ project: null, resolved: { ...base, ...r }, defaults: base, overridden, path: "~/.agent-bus/autonomy.json" });

let host: HTMLDivElement;
let root: Root;
let fakeClient: HubClient;
beforeEach(() => { stubMemoryStorage(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); fakeClient = makeClient(); });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const flush = () => act(async () => { await new Promise(r => setTimeout(r, 0)); });
function makeClient(): HubClient {
  const c = new HubClient("http://127.0.0.1:1");
  vi.spyOn(c, "policy").mockResolvedValue({ autonomy: { "*": 2 }, links: [] });
  vi.spyOn(c, "setAutonomy").mockResolvedValue({});
  const counts = { rounds: 7, firstGreen: 2, fixed: 1, gaveUp: 1, notSeat: 3 };
  vi.spyOn(c, "seatChecks").mockResolvedValue({ on: false, by: "", at: 0, counts });
  vi.spyOn(c, "seatChecksPut").mockImplementation(async (_project, on) => ({ on, by: "operator", at: 1, counts }));
  return c;
}

describe("nav search", () => {
  it("filters sections by label, description and inner rows", () => {
    expect(filterSections("").length).toBe(SECTIONS.length);
    expect(filterSections("handoff mode").map(s => s.id)).toEqual(["autonomy"]);
    expect(filterSections("machines").map(s => s.id)).toEqual(["machines"]);
    for (const query of ["projects", "sign in", "rename"]) expect(filterSections(query).map(s => s.id), query).toContain("machines");
    expect(filterSections("zzzz")).toEqual([]);
  });

  it("builds search hits from config schema keys and descriptions", () => {
    const schema = [{ key: "publishUsage", type: "boolean" as const, default: true, doc: "Synchronize billing telemetry with hubs." }];
    expect(filterSections("billing telemetry", schema).map(section => section.id)).toEqual(["accounts"]);
    expect(filterSections("billing telemetry")).toEqual([]);
  });

  it("lists only sections with real content", () => {
    expect(SECTIONS.map(s => s.id)).toEqual([
      "general", "live", "chat", "notifications", "keyboard", "accounts", "phone", "prompts", "setup", "agents", "autonomy", "tickets", "seats", "sessions", "logos", "sites", "source", "graph", "extensions", "hub", "machines", "identity", "privacy", "guardian", "about",
    ]);
  });

  it("renders only the matching groups and says so when nothing matches", () => {
    act(() => root.render(<SettingsNav sections={filterSections("keychain")} active="accounts" query="keychain" onQuery={() => {}} onPick={() => {}} />));
    expect(host.querySelector('[data-section="accounts"]')).not.toBeNull();
    expect(host.querySelector('[data-section="general"]')).toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Crew"]')).toBeNull();
    act(() => root.render(<SettingsNav sections={[]} active="accounts" query="x" onQuery={() => {}} onPick={() => {}} />));
    expect(host.textContent).toContain("No setting matches that search.");
  });
});

describe("dial dependencies", () => {
  it("push needs commit", () => {
    expect(dialBlockedBy("push", { ...base, commit: false })).toBe("commit");
    expect(dialBlockedBy("push", { ...base, commit: true })).toBeNull();
    expect(dialBlockedBy("commit", { ...base, commit: false })).toBeNull();
  });

  it("closes outer dials before inner ones when resetting", () => {
    const s: AutonomyState = { ...stateOf({ commit: false, push: true }), defaults: { ...base, commit: true, push: true } };
    expect(resetPlan(s)).toEqual([{ dial: "commit", value: "on" }]);
    const t: AutonomyState = { ...stateOf({ commit: true, push: true }), defaults: { ...base, commit: false, push: false } };
    expect(resetPlan(t).map(w => w.dial)).toEqual(["push", "commit"]);
  });

  it("disables a blocked dial with the reason in the row", async () => {
    const api = { get: vi.fn(async () => stateOf({ commit: false })), set: vi.fn() };
    act(() => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" api={api} />));
    await flush();
    const push = host.querySelector('[data-dial="Push after verifying"]');
    expect(push?.textContent).toContain("Only as open as Commit landed work allows");
    expect(push?.querySelector<HTMLButtonElement>('[role="switch"]')?.disabled).toBe(true);
    expect(push?.querySelector('[role="switch"]')?.getAttribute("title")).toContain("Only as open as Commit landed work allows");
  });
});

describe("changing a dial", () => {
  it.each([null, "trantor"])("reads and writes the baton dial for scope %s", async project => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    let baton: Resolved["baton"] = "auto";
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "autonomy_set" && args && "value" in args && (args.value === "ask" || args.value === "auto")) baton = args.value;
      return JSON.stringify(stateOf({ baton }, project ? ["baton"] : []));
    });
    await act(async () => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" />));
    if (project) await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "This project: trantor")!.click(); });
    const row = () => host.querySelector('[data-dial="Handoff mode"]')!;
    expect(row().querySelector('[aria-checked="true"]')?.textContent).toBe("Automatic");
    if (project) expect(row().textContent).toContain("override for trantor");
    for (const [label, value] of [["Ask", "ask"], ["Automatic", "auto"]]) {
      await act(async () => { [...row().querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === label)!.click(); });
      expect(row().querySelector('[aria-checked="true"]')?.textContent).toBe(label);
      expect(calls).toContainEqual({ cmd: "autonomy_set", args: { project, dial: "baton", value } });
    }
    expect(calls).toContainEqual({ cmd: "autonomy_get", args: { project } });
    await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "Reset to defaults")!.click(); });
    expect(row().querySelector('[aria-checked="true"]')?.textContent).toBe("Ask");
    expect(calls.filter(c => c.cmd === "autonomy_set")).toHaveLength(3);
  });

  it("reads and writes the direct agents dial like any other (#18107)", async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    let directAgents: Resolved["directAgents"] = "block";
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "autonomy_set" && args && "value" in args
        && (args.value === "block" || args.value === "warn" || args.value === "allow")) directAgents = args.value;
      return JSON.stringify(stateOf({ directAgents }, directAgents !== "block" ? ["directAgents"] : []));
    });
    await act(async () => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" />));
    const row = () => host.querySelector('[data-dial="Direct agents"]')!;
    expect(row().querySelector('[aria-checked="true"]')?.textContent).toBe("Block");
    await act(async () => { [...row().querySelectorAll<HTMLButtonElement>('[role="radio"]')].find(b => b.textContent === "Warn")!.click(); });
    expect(row().querySelector('[aria-checked="true"]')?.textContent).toBe("Warn");
    expect(calls).toContainEqual({ cmd: "autonomy_set", args: { project: null, dial: "directAgents", value: "warn" } });
    expect(row().textContent).toContain("changed");
  });

  it("does not display or reset retired dials returned by the CLI", async () => {
    const state = stateOf({});
    Object.assign(state.resolved, { deploy: true, swapDeadSeat: false, retryFailedTurn: false });
    Object.assign(state.defaults, { deploy: false, swapDeadSeat: true, retryFailedTurn: true });
    expect(resetPlan(state)).toEqual([]);
    mockIPC(() => JSON.stringify(state));
    await act(async () => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" />));
    for (const label of ["Deploy after pushing", "Replace a dead seat", "Retry a failed turn"]) {
      expect(host.querySelector(`[data-dial="${label}"]`)).toBeNull();
    }
    expect(filterSections("deploy")).toEqual([]);
  });

  it("writes through the same autonomy_set command classic uses", async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      return JSON.stringify(stateOf(cmd === "autonomy_set" ? { push: true } : {}));
    });
    act(() => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" />));
    await flush();
    const on = host.querySelector<HTMLButtonElement>('[data-dial="Push after verifying"] [role="switch"][aria-checked="false"]');
    expect(on?.closest("[data-dial]")?.querySelector("[data-switch-state]")?.textContent).toBe("Off");
    act(() => on?.click());
    await flush();
    expect(calls).toContainEqual({ cmd: "autonomy_get", args: { project: null } });
    expect(calls).toContainEqual({ cmd: "autonomy_set", args: { project: null, dial: "push", value: "on" } });
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Autonomy settings saved");
  });

  it("scopes the write to the project when This project is picked", async () => {
    const calls: Array<{ cmd: string; args: unknown }> = [];
    mockIPC((cmd, args) => { calls.push({ cmd, args }); return JSON.stringify(stateOf({}, ["commit"])); });
    act(() => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" />));
    await flush();
    const proj = [...host.querySelectorAll("button")].find(b => b.textContent === "This project: trantor");
    act(() => proj?.click());
    await flush();
    expect(calls).toContainEqual({ cmd: "autonomy_get", args: { project: "trantor" } });
    expect(host.textContent).toContain("override for trantor");
  });

  it("filters dial rows by the search query", async () => {
    mockIPC(() => JSON.stringify(stateOf({})));
    act(() => root.render(<AutonomyPage client={fakeClient} project="" query="handoff mode" />));
    await flush();
    expect(host.querySelector('[data-dial="Handoff mode"]')).not.toBeNull();
    expect(host.querySelector('[data-dial="Commit landed work"]')).toBeNull();
  });
});

describe("checks on finished cards (#17851)", () => {
  const row = () => host.querySelector("[data-dial=\"Run the card's check when a seat finishes\"]");
  it("shows the project's switch and writes it to the hub", async () => {
    mockIPC(() => JSON.stringify(stateOf({})));
    await act(async () => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" />));
    expect(row()?.textContent).toContain("7 rounds, 2 passed first time, 1 fixed by the seat after a failure, 1 given up, 3 not the seat's fault");
    const toggle = row()?.querySelector<HTMLButtonElement>('[role="switch"]');
    expect(toggle?.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle?.click());
    expect(fakeClient.seatChecksPut).toHaveBeenCalledWith("trantor", true);
    expect(row()?.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
  });
  it("needs a project, is found by search, and says when the hub refuses", async () => {
    mockIPC(() => JSON.stringify(stateOf({})));
    await act(async () => root.render(<AutonomyPage client={fakeClient} project="" query="" />));
    expect(row()).toBeNull();
    expect(filterSections("finished cards").map(s => s.id)).toEqual(["autonomy"]);
    vi.spyOn(fakeClient, "seatChecksPut").mockRejectedValue(new Error("owner permission required"));
    await act(async () => root.render(<AutonomyPage client={fakeClient} project="trantor" query="finished cards" />));
    await act(async () => row()?.querySelector<HTMLButtonElement>('[role="switch"]')?.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("owner permission required");
    expect(row()?.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
  });
});

describe("UpdateRow", () => {
  it("checks once on mount and shows an available update without a click", async () => {
    const commands: string[] = [];
    mockIPC(command => {
      commands.push(command);
      if (command === "app_update_install") return new Promise(() => {});
      if (command === "app_update_check") return {
        current: "2.0.0", latest: "2.0.1", tag: "app-v2.0.1", assetName: "Trantor.dmg",
        url: "https://example.test/Trantor.dmg", size: 1, updateAvailable: true,
      };
      return null;
    });
    act(() => root.render(<UpdateRow />));
    await flush();
    expect(commands.filter(command => command === "app_update_check")).toHaveLength(1);
    expect(host.textContent).toContain("Update available: v2.0.1");
    expect(host.textContent).toContain("Installs to /Applications/Trantor.app and relaunches it.");
    const install = [...host.querySelectorAll("button")].find(button => button.textContent === "Update to v2.0.1");
    await act(async () => { install!.click(); });
    expect(commands.filter(command => command === "app_update_install")).toHaveLength(1);
    expect(host.textContent).toContain("Downloading and installing to /Applications/Trantor.app; the app will relaunch from there.");
  });

  it("keeps Check now when no newer release is available", async () => {
    mockIPC(command => command === "app_update_check" ? {
      current: "2.0.1", latest: "2.0.1", tag: "app-v2.0.1", assetName: "Trantor.dmg",
      url: "https://example.test/Trantor.dmg", size: 1, updateAvailable: false,
    } : null);
    act(() => root.render(<UpdateRow />));
    await flush();
    const check = [...host.querySelectorAll("button")].find(button => button.textContent === "Check now");
    expect(check).toBeDefined();
  });
});

describe("boolean dials are switches (#13984 drill)", () => {
  it("renders role=switch with an On/Off word, and keeps the harness dial segmented", async () => {
    mockIPC(() => JSON.stringify(stateOf({ commit: true })));
    act(() => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" />));
    await flush();
    const commit = host.querySelector('[data-dial="Commit landed work"]');
    expect(commit?.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    expect(commit?.querySelector("[data-switch-state]")?.textContent).toBe("On");
    expect(commit?.querySelector('[role="radio"]')).toBeNull();
    const harness = host.querySelector('[data-dial="Your session"]');
    expect(harness?.querySelectorAll('[role="radio"]').length).toBe(2);
    expect(harness?.querySelector('[role="switch"]')).toBeNull();
  });
});

it("saves agent permissions only for the selected project and offers the existing handoff", async () => {
  const calls: Array<{ cmd: string; args: unknown }> = [];
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "orchestrator_status") return "idle";
    if (cmd === "handoff_now") return "ok";
    return JSON.stringify(stateOf({ harness: cmd === "autonomy_set" ? "prompt" : "bypass" }));
  });
  await act(async () => root.render(<AutonomyPage client={fakeClient} project="permission-project" query="" />));
  await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "This project: permission-project")!.click(); });
  const group = host.querySelector('[aria-label="Agent permissions for permission-project"]')!;
  expect(group.querySelector('[aria-pressed="true"]')?.textContent).toBe("Act without asking");
  expect(calls.some(c => c.cmd === "autonomy_set")).toBe(false);
  await act(async () => { [...group.querySelectorAll("button")].find(b => b.textContent === "Ask before acting")!.click(); });
  expect(calls.filter(c => c.cmd === "autonomy_set")).toEqual([
    { cmd: "autonomy_set", args: { project: "permission-project", dial: "harness", value: "prompt" } },
  ]);
  expect(host.textContent).toContain("It takes the new one when it next starts.");
  await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent === "Restart it now")!.click(); });
  expect(calls).toContainEqual({ cmd: "handoff_now", args: { project: "permission-project", reason: "clicked" } });
});


describe("appearance and save feedback", () => {
  const click = (text: string) => act(() => [...host.querySelectorAll("button")].find(b => b.textContent === text)?.click());

  it("persists vitality and density and reports the effective Reduce Motion override", async () => {
    const media = new Map<string, MediaQueryList>();
    const match = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation(query => {
      const list = match(query);
      Object.defineProperty(list, "matches", { configurable: true, value: false });
      media.set(query, list);
      return list;
    });
    act(() => root.render(<AppearanceRows />));
    click("Calm");
    expect(getAppearance().motionEnabled).toBe(false);
    expect(host.textContent).toContain("Status labels stay visible");
    click("Lively"); click("Comfortable");
    expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!)).toEqual({ density: "comfortable", vitality: "lively" });
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Appearance saved.");
    const motion = media.get("(prefers-reduced-motion: reduce)")!;
    act(() => {
      Object.defineProperty(motion, "matches", { configurable: true, value: true });
      motion.dispatchEvent(new Event("change"));
    });
    expect(getAppearance()).toMatchObject({ vitality: "lively", motionEnabled: false });
    expect(host.textContent).toContain("System Reduce Motion is on");
    expect(host.querySelector('[aria-label="Vitality"] [aria-pressed="true"]')?.textContent).toBe("Lively");
    act(() => {
      Object.defineProperty(motion, "matches", { configurable: true, value: false });
      motion.dispatchEvent(new Event("change"));
    });
    expect(getAppearance().motionEnabled).toBe(true);
  });

  it("reports failed appearance persistence and retries without losing the selected mode", () => {
    act(() => root.render(<AppearanceRows />));
    const storage = localStorage;
    vi.stubGlobal("localStorage", { getItem: storage.getItem.bind(storage), setItem: () => { throw new Error("Storage denied"); } });
    click("Calm");
    expect(getAppearance().vitality).toBe("calm");
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not save appearance");
    vi.stubGlobal("localStorage", storage);
    click("Calm");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Appearance saved.");
  });

  it("reports editor save errors and keeps the persisted value", () => {
    act(() => root.render(<GeneralPage query="editor" />));
    const storage = localStorage;
    vi.stubGlobal("localStorage", { getItem: storage.getItem.bind(storage), setItem: () => { throw new Error("Storage denied"); } });
    const select = host.querySelector<HTMLSelectElement>('select[aria-label="Open code in"]')!;
    const choose = () => act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, "cursor");
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    choose();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not save editor preference");
    expect(select.value).toBe("default");
    vi.stubGlobal("localStorage", storage); choose();
    expect(localStorage.getItem("tr.editor")).toBe("cursor");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Editor preference saved");
  });

  it("reports failed notification saves and restores the persisted switch state", () => {
    act(() => root.render(<NotificationsPage />));
    const storage = localStorage;
    vi.stubGlobal("localStorage", { getItem: storage.getItem.bind(storage), setItem: () => { throw new Error("Storage denied"); } });
    const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
    act(() => toggle.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not save notification preference");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    vi.stubGlobal("localStorage", storage);
    act(() => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelector('[role="status"]')?.textContent).toContain("Notification preference saved");
  });

  it("keeps a failed autonomy save visible and confirms only a successful retry", async () => {
    const api = { get: vi.fn(async () => stateOf({})), set: vi.fn().mockRejectedValueOnce(new Error("CLI offline")).mockResolvedValue(stateOf({ push: true })) };
    act(() => root.render(<AutonomyPage client={fakeClient} project="trantor" query="" api={api} />));
    await flush();
    const toggle = host.querySelector<HTMLButtonElement>('[data-dial="Push after verifying"] [role="switch"]')!;
    act(() => toggle.click()); await flush();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("CLI offline");
    expect(host.textContent).not.toContain("Autonomy settings saved");
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    act(() => toggle.click()); await flush();
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(host.textContent).toContain("Autonomy settings saved");
  });
});


it("acknowledges a source-control override only after the hub saves it", async () => {
  let overrides: PolicyOverrides = {};
  let revision = 1;
  const reply = () => ({ mode: "orchestrator" as const, revision, overrides, effective: POLICY_DEFAULTS.orchestrator });
  const client = {
    gitPolicy: vi.fn(async () => reply()),
    gitPolicyPut: vi.fn<HubClient["gitPolicyPut"]>(async (_project, patch) => {
      overrides = patch.overrides; revision++;
      return reply();
    }),
  };
  await act(async () => root.render(<SourceControlPage client={client} project="s6-policy-save" query="" />));
  const row = host.querySelector('[data-dial="Mixed: Land a seat\'s work in your checkout"]')!;
  await act(async () => [...row.querySelectorAll("button")].find(b => b.textContent === "Your click")?.click());
  expect(client.gitPolicyPut).toHaveBeenCalledWith("s6-policy-save", { mode: "orchestrator", revision: 1, overrides: { mixed: { land: "click" } } });
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Source-control policy saved.");
  expect(row.textContent).toContain("Effective: Your click");
});
