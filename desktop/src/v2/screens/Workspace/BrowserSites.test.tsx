// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { SitesPage } from "../Settings/SitesPage";
import { BrowserStart } from "./BrowserStart";
import { siteAddress } from "./projectSites";

// SAFETY: React reads this optional fixture flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement, root: Root;
let saved: string[][];
const sites = [{ name: "Production", url: "https://production.example/" }, { name: "Staging", url: "https://staging.example/" }];
beforeEach(() => {
  saved = [];
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => mem.get(key) ?? null, setItem: (key: string, value: string) => mem.set(key, value) });
  mockIPC((command, args) => {
    if (command === "read_file") return JSON.stringify({ text: JSON.stringify({ homepage: "https://suggested.example/" }), truncated: false });
    if (command !== "config_command") return null;
    // SAFETY: config_command is called here with the config API's string argument vector.
    const argv = (args as { args: string[] }).args;
    if (argv[2] === "set") saved.push(argv);
    return JSON.stringify({ value: { sites: argv[3].includes("empty") ? [] : sites } });
  });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });
const click = async (text: string) => act(async () => {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === text);
  expect(button).toBeTruthy(); button?.click();
});
it("offers saved project sites, honest local status, recent pages and settings", async () => {
  const navigate = vi.fn(), settings = vi.fn();
  const load = { history: async () => [{url: "https://recent.example/", title: "Recent", at: 1}], favorites: async () => [], permissions: async () => [] };
  await act(async () => root.render(<BrowserStart project="p" previews={[]} load={load} onNavigate={navigate} onSites={settings} />));
  await click("Production · production.example"); expect(navigate).toHaveBeenCalledWith(sites[0].url);
  expect([...host.querySelectorAll("button")].find(b => b.textContent === "Local dev · not running")?.disabled).toBe(true);
  await click("Recent"); expect(navigate).toHaveBeenLastCalledWith("https://recent.example/");
  await click("+ Add site"); expect(settings).toHaveBeenCalledOnce();
});
it("requires confirmation of a config suggestion before saving and scopes sites by project", async () => {
  await act(async () => root.render(<SitesPage project="empty-project" projects={["empty-project"]} />));
  expect(host.querySelectorAll('input')).toHaveLength(0);
  expect(saved).toHaveLength(0);
  await click("Use suggestion");
  expect(host.querySelector<HTMLInputElement>('input')?.value).toBe("Production");
  expect(saved).toHaveLength(0);
  await click("Save sites");
  expect(saved[0][3]).toBe("projects.empty-project.sites");
  expect(JSON.parse(saved[0][4])).toEqual({sites: [{name: "Production", url: "https://suggested.example/"}]});
});
it("accepts web addresses and rejects executable and file URLs", () => {
  expect(siteAddress("example.com")).toBe("https://example.com/");
  expect(siteAddress("http://localhost:3000")).toBe("http://localhost:3000/");
  expect(() => siteAddress("file:///tmp/page")).toThrow();
  expect(() => siteAddress("javascript://alert(1)")).toThrow();
});
it("explains an older CLI without exposing its unknown-key error", async () => {
  mockIPC(command => {
    if (command === "config_command") throw new Error("Unknown config key: projects.p.sites");
    return null;
  });
  const load = { history: async () => [], favorites: async () => [], permissions: async () => [] };
  await act(async () => root.render(<BrowserStart project="p" previews={[]} load={load} onNavigate={() => {}} />));
  expect(host.textContent).toContain("Update the Trantor CLI to use Sites");
  expect(host.textContent).not.toContain("Unknown config key");
  await act(async () => root.render(<SitesPage project="p" projects={["p"]} />));
  expect(host.textContent).toContain("Update the Trantor CLI to use Sites");
  expect(host.textContent).not.toContain("Unknown config key");
});

it("preserves other site errors instead of suggesting a CLI update", async () => {
  mockIPC(command => {
    if (command === "config_command") throw new Error("CLI connection unavailable");
    return null;
  });
  const load = { history: async () => [], favorites: async () => [], permissions: async () => [] };
  await act(async () => root.render(<BrowserStart project="p" previews={[]} load={load} onNavigate={() => {}} />));
  expect(host.textContent).toContain("Could not load sites: CLI connection unavailable");
  expect(host.textContent).not.toContain("Update the Trantor CLI");
});
it("shows the CLI update hint when saving sites meets an old CLI", async () => {
  mockIPC((command, args) => {
    if (command !== "config_command") return null;
    // SAFETY: config_command receives the config API's string argument vector.
    const argv = (args as { args: string[] }).args;
    if (argv[2] === "set") throw new Error("Unknown config key: projects.p.sites");
    return JSON.stringify({ value: { sites } });
  });
  await act(async () => root.render(<SitesPage project="p" projects={["p"]} />));
  await click("Save sites");
  expect(host.textContent).toContain("Update the Trantor CLI to use Sites");
  expect(host.textContent).not.toContain("Unknown config key");
});
