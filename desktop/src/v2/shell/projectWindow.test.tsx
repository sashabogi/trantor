// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockIPC, mockWindows, clearMocks } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { ShellV2 } from "../ShellV2";
import { POLICY_DEFAULTS } from "../gitPolicy";
import { FleetSettings } from "../screens/Settings/FleetSettings";
import { FLEET_PREFERENCES_KEY } from "./fleetPreferences";
import { windowProject, opensProjectWindow } from "./projectWindow";
import { useProjects } from "./useShellData";
import { ShellModeContext, saveMode, useShellMode } from "./shellMode";
import { readSizes, sizeKey } from "../screens/Workspace/layoutState";

const EMPTY = JSON.stringify({ peers: [], messages: [], tasks: [], proposals: [], holds: [], entries: [], machines: [] });
let host: HTMLDivElement;
let root: Root;
let memory: Map<string, string>;
let calls: { command: string; project?: string }[];
let openError = false;
let existingWindow = false;
let known: string[];
beforeEach(() => {
  known = ["alpha", "beta"];
  calls = [];
  openError = false;
  existingWindow = false;
  memory = new Map([
    ["trantor.v2.project", "beta"],
    ["trantor.v2.screen", "settings"],
    ["trantor.v2.rail.open", JSON.stringify(known)],
    ["trantor.v2.rail.expanded", "true"],
  ]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => memory.set(key, value),
    removeItem: (key: string) => memory.delete(key),
  });
  window.history.replaceState({}, "", "/");
  mockWindows("main");
  mockIPC((command, raw) => {
    const args = Object.fromEntries(Object.entries(raw ?? {}));
    calls.push({ command, project: String(args.project ?? "") });
    if (command === "known_projects") return known;
    if (command === "hub_for_project") return "http://127.0.0.1:4477";
    if (command === "identity_name") return "operator";
    if (command === "orchestrator_states") return {};
    if (command === "handoff_states" || command === "local_sessions") return [];
    if (command === "onboarding_get") return { flowVersion: 100, closedAt: Date.now() };
    if (command === "project_window_focus") return existingWindow;
    if (command === "project_window_open") {
      if (openError) throw new Error("window creation refused");
      return `project-${String(args?.project)}`;
    }
    if (command === "hub_request" && String(args?.path).endsWith("/git-policy")) {
      return { status: 200, body: JSON.stringify({ mode: "orchestrator", effective: POLICY_DEFAULTS.orchestrator, overrides: {}, revision: 1 }) };
    }
    if (command === "hub_request") return { status: 200, body: EMPTY };
    return null;
  }, { shouldMockEvents: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState({}, "", "/");
  clearMocks();
  vi.unstubAllGlobals();
});
const mount = () => act(async () => root.render(<ShellV2 />));
const opens = () => calls.filter(call => call.command === "project_window_open");
const railButton = (name: string) => host.querySelector<HTMLButtonElement>(`nav button[aria-label="${name}"]`)!;
const click = (button: HTMLElement) => act(async () => button.click());

function Projects({ pinned, name }: { pinned: string | null; name: string }) {
  const data = useProjects(pinned);
  return <button data-probe={name} onClick={() => data.setActive("beta")}>{data.active}</button>;
}

function ModeProbe() { return <span data-mode>{useShellMode()}</span>; }

describe("project windows", () => {
  it("keeps the window's Workspace mode when another window changes shared preferences", async () => {
    await act(async () => root.render(<ShellModeContext.Provider value="developer"><ModeProbe /></ShellModeContext.Provider>));
    await act(async () => saveMode("mixed"));
    expect(host.querySelector("[data-mode]")?.textContent).toBe("developer");
  });

  it("focuses a dedicated window on ordinary selection instead of opening a duplicate Workspace", async () => {
    existingWindow = true;
    await mount();
    await click(railButton("alpha"));
    expect(calls.filter(call => call.command === "project_window_focus").map(call => call.project)).toEqual(["alpha"]);
    expect(memory.get("trantor.v2.project")).toBe("beta");
    expect(opens()).toHaveLength(0);
  });

  it("decodes the project from this window's route, including reserved and Unicode characters", () => {
    expect(windowProject("?project=a%20%26%2F%C3%A9")).toBe("a &/é");
    expect(windowProject("?browser-bar=alpha")).toBeNull();
    expect(windowProject("?project=")).toBeNull();
    expect(opensProjectWindow("alpha", "beta", false)).toBe(true);
    expect(opensProjectWindow("alpha", "alpha", true)).toBe(false);
    expect(opensProjectWindow(null, undefined, true)).toBe(false);
    expect(opensProjectWindow(null, "beta", false)).toBe(false);
  });

  it("starts the pinned full Workspace with a collapsed rail despite another window's saved screen/project", async () => {
    window.history.replaceState({}, "", "/?project=alpha");
    await mount();
    expect(host.querySelector('main[data-screen="workspace"]')).not.toBeNull();
    expect(railButton("alpha, open")).not.toBeNull();
    expect(host.querySelector('nav[aria-label="Primary"]')?.getAttribute("data-expanded")).toBe("false");
    expect(memory.get("trantor.v2.project")).toBe("beta");
    expect(memory.get("trantor.v2.screen")).toBe("settings");
    expect(calls.filter(call => call.command === "operator_checkout_set").map(call => call.project)).toEqual(["alpha"]);
  });

  it("keeps independent project bindings when the main window switches and the registry temporarily omits a project", async () => {
    known = ["beta"];
    memory.set("trantor.v2.project", "alpha");
    await act(async () => root.render(<><Projects pinned="alpha" name="project" /><Projects pinned={null} name="main" /></>));
    expect(host.querySelector('[data-probe="project"]')?.textContent).toBe("alpha");
    await click(host.querySelector('[data-probe="main"]')!);
    expect(host.querySelector('[data-probe="main"]')?.textContent).toBe("beta");
    await click(host.querySelector('[data-probe="project"]')!);
    expect(host.querySelector('[data-probe="project"]')?.textContent).toBe("alpha");
    expect(memory.get("trantor.v2.project")).toBe("beta");
  });

  it("opens from Cmd-click and the rail menu without switching the main window", async () => {
    await mount();
    await act(async () => railButton("alpha").dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true })));
    expect(opens().map(call => call.project)).toEqual(["alpha"]);
    expect(memory.get("trantor.v2.project")).toBe("beta");
    await act(async () => railButton("beta").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })));
    await click([...host.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent === "Open in new window")!);
    expect(opens().map(call => call.project)).toEqual(["alpha", "beta"]);
  });

  it("removes the main Workspace when its project is opened from another window", async () => {
    memory.delete("trantor.v2.screen");
    await mount();
    await click(railButton("alpha"));
    expect(host.querySelector('main[data-screen="workspace"]')).not.toBeNull();
    await act(async () => emit("app://project-window-opened", "beta"));
    expect(host.querySelector('main[data-screen="workspace"]')).not.toBeNull();
    await act(async () => emit("app://project-window-opened", "alpha"));
    expect(host.querySelector('main[data-screen="dashboard"]')).not.toBeNull();
  });

  it("redirects another project from a pinned window and ignores another window's navigation", async () => {
    window.history.replaceState({}, "", "/?project=alpha");
    await mount();
    await click(railButton("beta"));
    expect(opens().map(call => call.project)).toEqual(["beta"]);
    expect(railButton("alpha, open")).not.toBeNull();
    await act(async () => emit("app://navigate", { screen: "board", project: "beta" }));
    expect(host.querySelector('main[data-screen="workspace"]')).not.toBeNull();
    expect(opens()).toHaveLength(1);
  });

  it("honors the default preference and reports native failures in the source window", async () => {
    memory.set(FLEET_PREFERENCES_KEY, JSON.stringify({ projectsInNewWindows: true }));
    openError = true;
    await mount();
    await click(railButton("alpha"));
    expect(opens()).toHaveLength(1);
    expect(host.textContent).toContain("Could not open alpha");
    expect(memory.get("trantor.v2.project")).toBe("beta");
  });

  it("offers a persistent on/off setting, initially off", async () => {
    await act(async () => root.render(<FleetSettings />));
    const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Open projects in new windows by default"]')!;
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await click(toggle());
    expect(JSON.parse(memory.get(FLEET_PREFERENCES_KEY)!).projectsInNewWindows).toBe(true);
    await click(toggle());
    expect(JSON.parse(memory.get(FLEET_PREFERENCES_KEY)!).projectsInNewWindows).toBe(false);
  });

  it("reopens the project's saved column sizes without borrowing another project's layout", () => {
    memory.set(sizeKey("orchestrator", "alpha", "chat"), "420");
    memory.set(sizeKey("orchestrator", "beta", "chat"), "600");
    expect(readSizes("alpha", "orchestrator").chat).toBe(420);
    expect(readSizes("beta", "orchestrator").chat).toBe(600);
    expect(readSizes("alpha", "orchestrator").chat).toBe(420);
  });

  it("closing the shell releases view subscriptions without stopping a session", async () => {
    window.history.replaceState({}, "", "/?project=alpha");
    await mount();
    calls.length = 0;
    await act(async () => root.render(null));
    expect(calls.filter(call => /(?:session|crew|orchestrator).*(?:stop|kill)|(?:stop|kill).*(?:session|crew|orchestrator)/.test(call.command))).toEqual([]);
  });
});
