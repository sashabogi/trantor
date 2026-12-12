// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { takeSettingsSection } from "../../shell/settingsIntent";
import { SettingsScreen } from "./index";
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
      if (args[0] === "list") return JSON.stringify({ path: "/bus/config.json", settings: [], schema: [], seatEnvFiles: [], runnerLimits: [] });
      const key = args[1];
      const value = key === "machineLabel" ? "local-machine" : key === "resourceGuardian.keep" ? [] : key.startsWith("low") || key === "resourceGuardian.treeBytes" ? 5 : true;
      return JSON.stringify({ key, value, default: value, configured: false, doc: key });
    }
    if (command === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", commit: false, push: false, baton: "ask" }, defaults: { harness: "prompt", commit: false, push: false, baton: "ask" }, overridden: [], path: "autonomy.json" });
    if (command === "plugin:app|version") return "2.0.0";
    if (command === "known_projects" || command === "agent_cli_compatibility") return [];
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

it("opens Settings on General", async () => {
  await render();
  expect(host.querySelector('[aria-current="page"]')?.getAttribute("data-section")).toBe("general");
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
  await pick("machines"); expect(host.textContent).toContain("local-machine"); expect(host.textContent).toContain("Health heartbeat");
  await pick("privacy"); expect(host.textContent).toContain("Reveal entries"); expect(host.textContent).toContain("0 entries");
  await pick("guardian"); expect(host.textContent).toContain("Per-tree memory cap (GiB)"); expect(host.textContent).toContain("Remaining thresholds");
});
