// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { ConfigValue } from "../../../shared/api/config";
import { HubClient } from "../../../shared/api/client";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { takeSettingsSection } from "../../shell/settingsIntent";
import { SettingsScreen } from "./index";
import { settingsConfigApi } from "./ConfigControls";
import { filterSections } from "./sections";


// SAFETY: React reads this flag to enable act warnings in DOM tests.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let client: HubClient;
beforeEach(() => {
  stubMemoryStorage();
  takeSettingsSection();
  mockIPC((command, payload) => {
    if (command === "config_command") {
      // SAFETY: config API supplies a string argv envelope to this fake Tauri boundary.
      const args = (payload as { args: string[] }).args.slice(2);
      if (args[0] === "deny") return JSON.stringify({ path: "/bus/leak-deny.txt", count: 0, entries: [] });
      if (args[0] === "list") return JSON.stringify({ path: "/bus/config.json", settings: [], schema: [{ key: "publishUsage", type: "boolean", default: true, doc: "Synchronize billing telemetry with hubs." }], seatEnvFiles: [], runnerLimits: [] });
      if (args[0] === "probes") return JSON.stringify({ project: args[1], path: `/bus/handoff-probes/${args[1]}.json`, probes: [] });
      const key = args[1];
      const crewDefaults = new Map<string, ConfigValue>([
        ["seatRetirement.idleHours", 2], ["seatRetirement.keep.trantor", []], ["projects.trantor.commitAuthor", null],
        ["resumeOnRestore", []], ["frozenProjects", []], ["paneRetireHours", 24], ["contextWarnFrac", 0.9],
        ["contextWindow", 0], ["autoHandoffPrompt", false], ["handoffPromptTimeout", 25], ["batonSpawn", true],
        ["batonClose", true], ["autoCloseOriginal", false], ["operatorNames", []],
      ]);
      if (crewDefaults.has(key)) return JSON.stringify({ key, value: crewDefaults.get(key), default: crewDefaults.get(key), configured: false, doc: key });
      const value = key === "machineLabel" ? "local-machine" : key === "resourceGuardian.keep" ? [] : key.startsWith("low") || key === "resourceGuardian.treeBytes" ? 5 : true;
      return JSON.stringify({ key, value, default: value, configured: false, doc: key });
    }
    if (command === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", commit: false, push: false, baton: "ask" }, defaults: { harness: "prompt", commit: false, push: false, baton: "ask" }, overridden: [], path: "autonomy.json" });
    if (command === "plugin:app|version") return "2.0.0";
    if (command === "known_projects") return ["trantor"];
    if (command === "agent_cli_compatibility") return [];
    if (command === "hub_for_project") return "http://127.0.0.1:1";
    if (command === "identity_name") return "test";
    if (command === "relay_chat_get") return false;
    if (command === "trantor_cli_compatibility") return { compatible: true };
    if (command === "agent_settings_status") return JSON.stringify({ default: null, agents: [] });
    return null;
  });
  client = new HubClient("http://127.0.0.1:1");
  vi.spyOn(client, "policy").mockResolvedValue({ autonomy: { "*": 2 }, links: [] });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const render = () => act(async () => { root.render(<SettingsScreen client={client} project="trantor" onNavigate={vi.fn()} />); });
const pick = (id: string) => act(async () => { host.querySelector<HTMLButtonElement>(`[data-section="${id}"]`)!.click(); });

it("opens Settings on General with the shared page header", async () => {
  await render();
  expect(host.querySelector('[aria-current="page"]')?.getAttribute("data-section")).toBe("general");
  const header = host.querySelector("[data-page-header]");
  expect(header?.querySelector("h1")?.textContent).toBe("General");
  expect(header?.querySelectorAll("p")).toHaveLength(1);
});

it("ties settings rows, navigation and the content gutter to the density preference", async () => {
  await render();
  expect(host.querySelector('[data-settings-control="Density"]')?.className).toContain("v2-settings-row");
  expect(host.querySelector('aside[aria-label="Settings sections"]')?.className).toContain("v2-settings-nav");
  expect(host.querySelector("[data-settings-content]")?.className).toContain("v2-settings-content");
  expect(host.querySelector("[data-settings-page]")?.className).toContain("v2-settings-page");
  expect(host.querySelector("[data-settings-page]")?.className).not.toContain("mx-auto");
});

it("renders Phone once on its own page and never under Autonomy", async () => {
  await render(); await pick("phone");
  expect(host.querySelectorAll("#relay-chat-label")).toHaveLength(1);
  await pick("autonomy");
  expect(host.querySelectorAll("#relay-chat-label")).toHaveLength(0);
  expect(host.textContent).not.toContain("Always asks, at every level");
});

it("has no Working agreements section, content or search entry", async () => {
  await render(); await pick("autonomy");
  expect(host.querySelector('[data-section="agreements"]')).toBeNull();
  expect(host.textContent).not.toContain("Working agreements");
  expect(filterSections("working agreements")).toEqual([]);
});

it("keeps agent CLI versions in Agents and the app updater in General", async () => {
  await render();
  expect(host.textContent).toContain("Check now");
  await pick("about");
  expect(host.textContent).not.toContain("Check now");
  expect(host.textContent).not.toContain("Agent CLIs");
  await pick("agents");
  expect(host.textContent).toContain("Agent CLIs");
  expect(filterSections("agent clis").map(s => s.id)).toEqual(["agents"]);
  expect(filterSections("licenses")).toEqual([]);
});


it("routes the new system pages and mounts the account, update and machine controls", async () => {
  await render();
  expect(host.textContent).toContain("Check for CLI updates at session start");
  expect(host.textContent).toContain("Desktop notice for CLI updates");
  await pick("accounts"); expect(host.textContent).toContain("Low balance (USD)"); expect(host.textContent).toContain("Publish usage");
  await pick("machines"); expect(host.textContent).toContain("The computers your agents work on.");
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Open This Mac"]')!.click(); });
  expect(host.textContent).toContain("local-machine"); expect(host.textContent).toContain("Health heartbeat");
  await pick("privacy"); expect(host.textContent).toContain("Reveal entries"); expect(host.textContent).toContain("0 entries");
  await pick("guardian"); expect(host.textContent).toContain("Per-tree memory cap (GiB)"); expect(host.textContent).toContain("Remaining thresholds");
});


it("keeps both slices in their groups and routes every new page", async () => {
  await render();
  for (const id of ["seats", "sessions"]) {
    const button = host.querySelector(`[data-section="${id}"]`)!;
    expect(button.closest('[role="group"]')?.getAttribute("aria-label")).toBe("Crew");
  }
  for (const id of ["privacy", "guardian"]) {
    const button = host.querySelector(`[data-section="${id}"]`)!;
    expect(button.closest('[role="group"]')?.getAttribute("aria-label")).toBe("System");
  }
  await pick("seats");
  expect(host.textContent).toContain("Keep these seats");
  expect(host.textContent).toContain("Author email");
  expect(host.textContent).toContain("Runner limits");
  await pick("sessions");
  expect(host.textContent).toContain("Restore after reboot");
  expect(host.textContent).toContain("Handoff threshold (%)");
  expect(host.textContent).toContain("/bus/handoff-probes/trantor.json");
  await pick("privacy"); expect(host.textContent).toContain("Reveal entries");
  await pick("guardian"); expect(host.textContent).toContain("Per-tree memory cap (GiB)");
});

it("lands a schema search hit on the matching control and highlights it briefly", async () => {
  await render();
  const search = host.querySelector<HTMLInputElement>("#settings-search")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "billing telemetry");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const control = host.querySelector<HTMLElement>('[data-dial="Publish usage"]')!;
  expect(host.querySelector('[aria-current="page"]')?.getAttribute("data-section")).toBe("accounts");
  expect(host.querySelector('[data-settings-control="Low balance (USD)"]')).toBeNull();
  expect(control.classList.contains("ring-2")).toBe(true);
});

 it("scrolls again each time the same search result is clicked", async () => {
  const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  await render();
  const search = host.querySelector<HTMLInputElement>("#settings-search")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Publish usage");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const hit = host.querySelector<HTMLButtonElement>('[data-setting-hit="publishUsage"]')!;
  await act(async () => hit.click());
  scrolled.mockClear();
  await act(async () => hit.click());
  expect(scrolled.mock.instances).toContain(host.querySelector('[data-settings-key="publishUsage"]'));
});

it("waits for a slow setting read before scrolling to the selected control", async () => {
  vi.useFakeTimers();
  const get = settingsConfigApi.configGet;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(settingsConfigApi, "configGet").mockImplementation(async key => {
    if (key === "publishUsage") await pending;
    return get(key);
  });
  const scrolled = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  try {
    await render();
    const search = host.querySelector<HTMLInputElement>("#settings-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "Publish usage");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[data-setting-hit="publishUsage"]')!.click());
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    scrolled.mockClear();
    await act(async () => { release(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(scrolled.mock.instances).toContain(host.querySelector('[data-settings-key="publishUsage"]'));
  } finally { vi.useRealTimers(); }
});
