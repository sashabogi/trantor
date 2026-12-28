import { mockLegacyInboxIPC as mockIPC } from "../features/inbox/legacyInbox.testkit";
// @vitest-environment happy-dom
// #v2-F: the shell mounts on the real client calls, routes every rail entry, frames project
// screens with the lens tabs.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockWindows, clearMocks } from "@tauri-apps/api/mocks";
import { ShellV2, LensScreenView } from "./ShellV2";
import { ONBOARDING_REOPENED } from "../features/onboarding/onboardingApi";
import { POLICY_DEFAULTS } from "./gitPolicy";
import type { Mode } from "./shell/shellMode";
import { takeBoardCard } from "./shell/boardIntent";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// One empty body that satisfies every list endpoint the shell polls.
const EMPTY = JSON.stringify({ peers: [], messages: [], cursor: 0, tasks: [], proposals: [], holds: [], entries: [], machines: [], ts: Date.now(), staleAfterMs: 90_000 });

const overrides = new Map<string, unknown>();
const calls: string[] = [];
const ipc: { command: string; args: unknown }[] = [];
let host: HTMLDivElement;
let root: Root;
let mem: Map<string, string>;
let hubMode: Mode;
let policyStatus = 200;
let revision = 0;
beforeEach(() => {
  policyStatus = 200;
  hubMode = "orchestrator"; revision += 100;
  overrides.clear(); calls.length = 0; ipc.length = 0;
  // #14589: the rail lists the open projects; these tests open both known ones.
  mem = new Map([["trantor.v2.rail.open", JSON.stringify(["example-project-c", "trantor"])]]);
  // #14588: the configured 1280px window, where the title row shows the full mode segment
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
    removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  mockIPC((command, args) => {
    if (command === "orchestrator_states") return {};
    calls.push(command);
    ipc.push({ command, args });
    if (overrides.has(command)) return overrides.get(command);
    if (command === "known_projects") return ["example-project-c", "trantor"];
    if (command === "hub_for_project") return "http://127.0.0.1:4477";
    if (command === "identity_name") return "owner";
    // #13987 drill: the chat column now always mounts Chat, which polls handoff state.
    if (command === "handoff_states") return [];
    if (command === "local_sessions") return [{ project: "trantor", status: "working" }];
    if (command === "hub_request" && args && "path" in args && String(args.path).endsWith("/git-policy")) {
      if (args.method === "PUT") {
        hubMode = JSON.parse(String(args.body)).mode;
        revision++;
      }
      if (policyStatus !== 200) return { status: policyStatus, body: JSON.stringify({ error: "unknown project" }) };
      return { status: 200, body: JSON.stringify({ mode: hubMode, overrides: {}, revision, effective: POLICY_DEFAULTS[hubMode] }) };
    }
    if (command === "hub_request") return { status: 200, body: EMPTY };
    if (command === "plugin:event|listen") return 1;
    return null;
  }, { shouldMockEvents: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
// The unmount is awaited so Chat's event unlisten settles before the mocks are cleared.
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); clearMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const mount = () => act(async () => { root.render(<ShellV2 />); });
const click = (sel: string) => act(async () => { host.querySelector<HTMLElement>(sel)?.click(); });
const heading = () => host.querySelector("main h1")?.textContent;

describe("ShellV2", () => {
  // First: the confirmed policies other tests leave cached would answer for the hub.
  // #17722: the strict policy that guards git until the hub answers is Developer's; it must not pick the layout.
  it("keeps the current layout for a project the hub cannot answer for", async () => {
    policyStatus = 404;
    await mount();
    await click('nav button[aria-label="example-project-c"]');
    const selected = () => host.querySelector('[aria-label="Mode"] button[aria-pressed="true"]')?.textContent;
    expect(selected()).toBe("Orchestrator");
    const mixed = [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Mode"] button')].find(b => b.textContent === "Mixed");
    await act(async () => { mixed?.click(); });
    expect(selected()).toBe("Mixed");
  });

  it("a project nobody set keeps the layout on screen and shows the guard the hub enforces", async () => {
    hubMode = "developer"; revision = 0;
    await mount();
    await click('nav button[aria-label="trantor"]');
    expect(host.querySelector('[data-effective-policy]')?.getAttribute("aria-label")).toContain("push: Your click");
    expect(host.querySelector('[aria-label="Mode"] button[aria-pressed="true"]')?.textContent).toBe("Orchestrator");
  });

  it("uses the hub mode over local state and refreshes on focus", async () => {
    mockWindows("main");
    hubMode = "developer";
    await mount();
    await click('nav button[aria-label="trantor"]');
    const selected = () => host.querySelector('[aria-label="Mode"] button[aria-pressed="true"]')?.textContent;
    expect(selected()).toBe("Developer");
    hubMode = "mixed"; revision++;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(selected()).toBe("Mixed");
    hubMode = "orchestrator"; revision++;
    await act(async () => { await emit(TauriEvent.WINDOW_FOCUS); });
    expect(selected()).toBe("Orchestrator");
  });

  it("writes a selected mode when the hub changed behind the app", async () => {
    await mount();
    await click('nav button[aria-label="trantor"]');
    expect(host.querySelector('[aria-label="Mode"] button[aria-pressed="true"]')?.textContent).toBe("Orchestrator");
    hubMode = "developer"; revision++;
    const before = revision;
    await act(async () => { [...host.querySelectorAll<HTMLButtonElement>('[aria-label="Mode"] button')].find(b => b.textContent === "Orchestrator")!.click(); });
    expect(hubMode).toBe("orchestrator");
    expect(revision).toBe(before + 1);
  });

  it("starting a project switches it to Orchestrator mode, once", async () => {
    hubMode = "developer";
    await mount();
    await click('nav button[aria-label="example-project-c"]');
    const selected = () => host.querySelector('[aria-label="Mode"] button[aria-pressed="true"]')?.textContent;
    expect(selected()).toBe("Developer");
    await click('button[aria-label="Start example-project-c"]');
    expect(selected()).toBe("Orchestrator");
    expect(host.querySelector('[data-layout="orchestrator"]')).not.toBeNull();
    expect(hubMode).toBe("orchestrator");
    expect(calls.filter(command => command === "project_wake")).toHaveLength(1);
  });

  it("opens on the dashboard with the full rail and the plans bar", async () => {
    await mount();
    expect(heading()).toBe("Dashboard");
    const rail = host.querySelector('nav[aria-label="Primary"]');
    for (const name of ["Dashboard", "Inbox", "Messages", "Agents", "Usage and costs", "Extensions", "All projects"]) {
      expect(rail?.querySelector(`button[aria-label="${name}"]`), name).not.toBeNull();
    }
    expect(rail?.querySelector('button[aria-label="trantor"]')).not.toBeNull();
    expect(host.querySelector('footer[aria-label="Plans and balances"]')).not.toBeNull();
    expect(host.querySelector('[role="group"][aria-label="Mode"]')).toBeNull();
    expect(rail?.querySelector('button[aria-label="Settings"]')).toBeNull();
    expect(host.querySelector('header[data-title-row] button[aria-label="Settings"]')).not.toBeNull();
  });

  it("routes each fleet screen to its own heading", async () => {
    await mount();
    const cases: [string, string][] = [["Inbox", "Inbox"], ["Agents", "Agents"], ["Usage and costs", "Usage and costs"],
      ["Extensions", "Extensions and tools"], ["Settings", "Settings"], ["All projects", "All projects"]];
    for (const [label, title] of cases) {
      await click(label === "Settings" ? 'header button[aria-label="Settings"]' : `nav button[aria-label="${label}"]`);
      expect(heading(), label).toBe(title);
    }
  });

  it("keeps fleet controls and search global, then restores the project cluster", async () => {
    await mount();
    for (const label of ["Dashboard", "Inbox", "Agents", "Usage and costs", "Settings"]) {
      await click(label === "Settings" ? 'header button[aria-label="Settings"]' : `nav button[aria-label="${label}"]`);
      expect(host.querySelector('[data-project-menu]'), label).toBeNull();
      expect(host.querySelector('[aria-label="Mode"]'), label).toBeNull();
      expect(host.querySelector('[data-effective-policy]'), label).toBeNull();
      expect(host.querySelector('header')?.textContent).toContain("Search everything");
      expect(host.querySelector('[data-project-list] [aria-current="page"]')).toBeNull();
    }
    await click('header button[aria-label="Search"]');
    expect(host.querySelector<HTMLInputElement>('[aria-label="Search scope"]')?.value).toBe("global");
    expect(host.querySelector('input[placeholder="Search all projects"]')).not.toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await click('nav button[aria-label="trantor"]');
    expect(host.querySelector('[data-project-menu]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Mode"]')).not.toBeNull();
    expect(host.querySelector('[data-effective-policy]')).not.toBeNull();
    expect(host.querySelector('header')?.textContent).toContain("Search trantor");
  });

  it("Settings can restore project controls on fleet screens", async () => {
    await mount();
    await click('header button[aria-label="Settings"]');
    await click('button[aria-label="Adapt the top bar to the current screen"]');
    expect(host.querySelector('[data-project-menu]')).not.toBeNull();
    expect(host.querySelector('[aria-label="Mode"]')).not.toBeNull();
    expect(host.querySelector('header')?.textContent).toContain("Search example-project-c");
    await click('nav button[aria-label="Dashboard"]');
    expect(host.querySelector('[data-project-menu]')).not.toBeNull();
    await click('header button[aria-label="Search"]');
    expect(host.querySelector<HTMLInputElement>('[aria-label="Search scope"]')?.value).toBe("project");
  });

  it("frames project screens with the header and the six lens tabs", async () => {
    await mount();
    await click('nav button[aria-label="trantor"]');
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
    const tabs = [...host.querySelectorAll('[role="tablist"][aria-label="Lenses"] [role="tab"]')].map(t => t.textContent?.replace(/\d+$/, ""));
    expect(tabs).toEqual(["Workspace", "Graph", "Board", "Feed", "Bus"]);
    await act(async () => { [...host.querySelectorAll<HTMLElement>('[role="tablist"][aria-label="Lenses"] [role="tab"]')].find(t => t.textContent?.startsWith("Board"))?.click(); });
    expect(host.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toContain("Board");
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("board");
  });

  // #14070: the mode switch was a dead control. #14619: it rearranges the Workspace in place and keeps one lens order.
  it("keeps the Workspace on screen in Developer and Orchestrator, with the same five lenses", async () => {
    await mount();
    await click('nav button[aria-label="trantor"]');
    const mode = (name: string) => [...host.querySelectorAll<HTMLElement>('[role="group"][aria-label="Mode"] button')].find(b => b.textContent === name);
    const tabs = () => [...host.querySelectorAll('[role="tablist"][aria-label="Lenses"] [role="tab"]')].map(t => t.textContent?.replace(/\d+$/, ""));
    await act(async () => { mode("Developer")?.click(); });
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
    expect(host.querySelector('[data-layout="developer"]')).not.toBeNull();
    expect(tabs()).toEqual(["Workspace", "Graph", "Board", "Feed", "Bus"]);
    expect(host.querySelector("main h1")).toBeNull();
    expect(mode("Developer")?.getAttribute("aria-pressed")).toBe("true");
    // #14621: Mixed is the Developer layout with the selected seat's changes up for review.
    await act(async () => { mode("Mixed")?.click(); });
    expect(mode("Mixed")?.getAttribute("aria-disabled")).toBeNull();
    expect(mode("Mixed")?.getAttribute("aria-pressed")).toBe("true");
    expect(host.querySelector('[data-layout="developer"]')).not.toBeNull();
    expect(tabs()).toEqual(["Workspace", "Graph", "Board", "Feed", "Bus"]);
    await act(async () => { mode("Orchestrator")?.click(); });
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
    expect(host.querySelector('[data-layout="orchestrator"]')).not.toBeNull();
    expect(tabs()).toEqual(["Workspace", "Graph", "Board", "Feed", "Bus"]);
    expect(host.querySelector("main h1")).toBeNull();
  });

  it("offers Settings without a classic switch in the account menu", async () => {
    await mount();
    await click('button[aria-label="Account: owner"]');
    const item = [...host.querySelectorAll('[role="menu"] [role="menuitem"]')].find(b => b.textContent === "Back to classic");
    expect(item).toBeUndefined();
    expect(host.querySelector('[role="menu"]')?.textContent).toContain("Settings");
  });

  // #14584: the app socket's app_navigate emits app://navigate from Rust; the shell follows it.
  it("follows app://navigate events and ignores screens it cannot show", async () => {
    await mount();
    await act(async () => {});
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("dashboard");
    // #14619: an old Code name lands on the Workspace that replaced it
    await act(async () => { await emit("app://navigate", { screen: "code", project: "trantor" }); });
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
    await act(async () => { await emit("app://navigate", { screen: "bogus" }); });
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
    await act(async () => { await emit("app://navigate", { screen: "settings" }); });
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("settings");
  });

  const OPEN = JSON.stringify({ flowVersion: 2, closedAt: null, lastCompletedStep: null });
  const CLOSED = JSON.stringify({ flowVersion: 2, closedAt: 1, lastCompletedStep: "project" });
  const RETURNING = JSON.stringify({ flowVersion: 1, closedAt: 1, lastCompletedStep: "project" });
  const SETUP_GAP = { node: "v22.0.0", npm: true, trantor: null, trantorCompatible: false, trantorMinimum: "0.18.47", herdr: null };
  const wizardButton = (text: string) =>
    [...host.querySelectorAll<HTMLButtonElement>('[data-testid="wizard-frame"] button')].find(b => b.textContent?.includes(text));

  it("mounts the onboarding wizard on Welcome and advances to Check your setup when onboarding is open", async () => {
    overrides.set("onboarding_get", OPEN);
    overrides.set("setup_check", SETUP_GAP);
    await mount();
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("Welcome");
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("1 / 8");
    await act(async () => { wizardButton("Continue")?.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("Check your setup");
    expect(host.querySelector('[data-setup-row="trantor"]')?.getAttribute("data-status")).toBe("missing");
  });

  it("does not mount the wizard once v2 onboarding is closed", async () => {
    overrides.set("onboarding_get", CLOSED);
    await mount();
    expect(host.querySelector('[data-testid="wizard-frame"]')).toBeNull();
  });

  it("Show onboarding again from Settings reopens the wizard and closing navigates to Workspace", async () => {
    overrides.set("onboarding_get", CLOSED);
    overrides.set("setup_check", { ...SETUP_GAP, trantor: "0.18.99", trantorCompatible: true, herdr: "/bin/herdr" });
    await mount();
    await click('header button[aria-label="Settings"]');
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("settings");
    expect(host.querySelector('[data-testid="wizard-frame"]')).toBeNull();

    overrides.set("onboarding_get", OPEN);
    await act(async () => { window.dispatchEvent(new Event(ONBOARDING_REOPENED)); });
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("Welcome");
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("1 / 8");

    await act(async () => { wizardButton("Skip tour")?.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[data-testid="wizard-frame"]')).toBeNull();
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
  });

  it("offers returning v1 users the 3-step tour once and Done navigates to Workspace", async () => {
    overrides.set("onboarding_get", RETURNING);
    overrides.set("onboarding_close", CLOSED);
    await mount();
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("1 / 3");
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("How the crew works");

    await act(async () => { wizardButton("Continue")?.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("2 / 3");
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("Autonomy and git modes");

    await act(async () => { wizardButton("Continue")?.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("3 / 3");
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("Tour");

    await act(async () => { wizardButton("Done")?.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(calls).toContain("onboarding_close");
    expect(host.querySelector('[data-testid="wizard-frame"]')).toBeNull();
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");

    overrides.set("onboarding_get", CLOSED);
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount();
    expect(host.querySelector('[data-testid="wizard-frame"]')).toBeNull();
  });

  it("step 5 Settings > Machines link closes the wizard and opens Settings on Machines", async () => {
    overrides.set("onboarding_get", JSON.stringify({ flowVersion: 2, closedAt: null, lastCompletedStep: "crew" }));
    overrides.set("onboarding_close", CLOSED);
    await mount();
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("Machines, hub and phone");
    await act(async () => { wizardButton("Open Settings > Machines")?.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[data-testid="wizard-frame"]')).toBeNull();
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("settings");
    expect(host.querySelector('[aria-current="page"]')?.getAttribute("data-section")).toBe("machines");
  });

  it("step 8 Done navigates to the Workspace of the selected project", async () => {
    overrides.set("onboarding_get", JSON.stringify({ flowVersion: 2, closedAt: null, lastCompletedStep: "tour" }));
    overrides.set("onboarding_close", CLOSED);
    await mount();
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("Start a project");
    await act(async () => { wizardButton("trantor")?.click(); await Promise.resolve(); });
    await act(async () => { wizardButton("Done")?.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[data-testid="wizard-frame"]')).toBeNull();
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
    expect(ipc.find(c => c.command === "project_lens_set")?.args).toEqual({ project: "trantor", lens: "workspace" });
  });

  it("step 5 Settings > Phone link switches an already-open Settings screen to Phone", async () => {
    overrides.set("onboarding_get", CLOSED);
    overrides.set("trantor_cli_compatibility", { installed: "0.18.99", minimum: "0.18.47", compatible: true, reason: null });
    overrides.set("provider_status", JSON.stringify([{
      provider: "codex", label: "Codex", kind: "windows", connect: "cli-login",
      binary: { name: "codex", installed: true, path: "/usr/bin/codex" },
      auth: { artifact: null, present: true, mode: null },
      state: "connected", reason: "", usage: null, actions: ["recheck"],
    }]));
    await mount();
    await click('header button[aria-label="Settings"]');
    expect(host.querySelector('[aria-current="page"]')?.getAttribute("data-section")).toBe("general");

    overrides.set("onboarding_get", JSON.stringify({ flowVersion: 2, closedAt: null, lastCompletedStep: null }));
    overrides.set("onboarding_close", CLOSED);
    await act(async () => { window.dispatchEvent(new Event(ONBOARDING_REOPENED)); });
    for (let i = 0; i < 4; i++) {
      await act(async () => {
        const next = [...host.querySelectorAll<HTMLButtonElement>('[data-testid="wizard-frame"] button')]
          .find(b => b.textContent?.includes("Continue") || b.textContent?.includes("Skip for now"));
        next?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
    }
    expect(host.querySelector('[data-testid="wizard-frame"]')?.textContent).toContain("Machines, hub and phone");
    await act(async () => { wizardButton("Open Settings > Phone")?.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[data-testid="wizard-frame"]')).toBeNull();
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("settings");
    expect(host.querySelector('[aria-current="page"]')?.getAttribute("data-section")).toBe("phone");
  });

  it("shows the too-old CLI banner and clears both the banner and per-page errors after a passing focus recheck", async () => {
    overrides.set("onboarding_get", CLOSED);
    overrides.set("trantor_cli_compatibility", { installed: "0.1.0", minimum: "0.18.47", compatible: false, reason: "trantor CLI 0.1.0 is older than this app needs (0.18.47)" });
    overrides.set("provider_status", JSON.stringify([{
      provider: "codex", label: "Codex", kind: "windows", connect: "cli-login",
      binary: { name: "codex", installed: true, path: "/usr/bin/codex" },
      auth: { artifact: null, present: true, mode: null },
      state: "connected", reason: "", usage: null, actions: ["recheck"],
    }]));
    await mount();
    await click('header button[aria-label="Settings"]');
    await click('[data-section="accounts"]');
    expect(host.querySelector("[data-trantor-cli-banner]")?.textContent).toContain("older than this app needs");
    expect(host.querySelector('main [role="alert"]')?.textContent).toContain("older than this app needs");

    overrides.set("trantor_cli_compatibility", { installed: "0.18.47", minimum: "0.18.47", compatible: true, reason: null });
    await act(async () => { window.dispatchEvent(new Event("focus")); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();
    expect(host.querySelector('main [role="alert"]')).toBeNull();
    expect(host.querySelector('[data-provider="codex"]')).not.toBeNull();
  });

  it("clears the too-old CLI banner and per-page errors on Tauri window focus without a DOM focus event", async () => {
    mockWindows("main");
    overrides.set("onboarding_get", CLOSED);
    overrides.set("trantor_cli_compatibility", { installed: "0.1.0", minimum: "0.18.47", compatible: false, reason: "trantor CLI 0.1.0 is older than this app needs (0.18.47)" });
    overrides.set("provider_status", JSON.stringify([{
      provider: "codex", label: "Codex", kind: "windows", connect: "cli-login",
      binary: { name: "codex", installed: true, path: "/usr/bin/codex" },
      auth: { artifact: null, present: true, mode: null },
      state: "connected", reason: "", usage: null, actions: ["recheck"],
    }]));
    await mount();
    await click('header button[aria-label="Settings"]');
    await click('[data-section="accounts"]');
    expect(host.querySelector("[data-trantor-cli-banner]")?.textContent).toContain("older than this app needs");
    expect(host.querySelector('main [role="alert"]')?.textContent).toContain("older than this app needs");

    overrides.set("trantor_cli_compatibility", { installed: "0.18.47", minimum: "0.18.47", compatible: true, reason: null });
    await act(async () => {
      await emit(TauriEvent.WINDOW_FOCUS);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector("[data-trantor-cli-banner]")).toBeNull();
    expect(host.querySelector('main [role="alert"]')).toBeNull();
    expect(host.querySelector('[data-provider="codex"]')).not.toBeNull();
  });

  it("starts the local hub once at mount and shows it running", async () => {
    overrides.set("local_hub_ensure", { state: "started", detail: null, logPath: "/h/hub.log" });
    await mount();
    expect(calls.filter(c => c === "local_hub_ensure")).toHaveLength(1);
    expect(host.querySelector("[data-local-hub]")?.textContent).toBe("Local hub running");
  });

  it("a failed hub start names the log and Retry starts it again", async () => {
    overrides.set("local_hub_ensure", { state: "failed", detail: "boom", logPath: "/h/hub.log" });
    await mount();
    expect(host.querySelector("[data-local-hub]")?.textContent).toContain("/h/hub.log");
    await click("[data-local-hub] button");
    expect(calls.filter(c => c === "local_hub_ensure")).toHaveLength(2);
  });

  it("with no projects a lens offers Start a project, not a CLI instruction", async () => {
    const onStartProject = vi.fn();
    // SAFETY: LensScreenView returns before reading client or project fields when no project is set.
    const props = { client: {}, project: null, onNavigate: vi.fn(), onStartProject } as never;
    await act(async () => { root.render(<LensScreenView screen="workspace" props={props} me="m" />); });
    expect(host.textContent).toContain("No projects yet.");
    expect(host.textContent).not.toContain("trantor hub set");
    await click("button");
    expect(onStartProject).toHaveBeenCalledOnce();
  });

  // #14495: a palette card result opens the Board with that card's drawer, as classic AppShell did.
  it("a palette card result opens the Board with that card's drawer", async () => {
    const card = { id: 77, project: "trantor", title: "Palette drill card", status: "todo", updated: Date.now() - 1000 };
    const body = (task?: { task: typeof card & { checklist: { text: string; done: boolean }[] } }) => JSON.stringify({
      peers: [], messages: [], cursor: 0, tasks: [card], proposals: [], pendingCount: 0, holds: [],
      events: [], entries: [], machines: [], ts: Date.now(), staleAfterMs: 90_000, ...task,
    });
    mockIPC((command, args) => {
    if (command === "orchestrator_states") return {};
      calls.push(command);
      if (command === "known_projects") return ["trantor"];
      if (command === "hub_for_project") return "http://127.0.0.1:4477";
      if (command === "identity_name") return "owner";
      if (command === "handoff_states") return [];
      if (command === "local_sessions") return [{ project: "trantor", status: "working" }];
      if (command === "plugin:event|listen") return 1;
      if (command === "search_files") return "[]";
      if (command === "hub_request") {
        // SAFETY: mockIPC types args as unknown; hub_request carries the signed request's own fields.
        const named = (args ?? {}) as { path?: string };
        if (named.path?.startsWith("/card?id=")) return { status: 200, body: body({ task: { ...card, checklist: [] } }) };
        return { status: 200, body: body() };
      }
      return null;
    }, { shouldMockEvents: true });
    await mount();
    await click('nav button[aria-label="trantor"]');
    await click('button[title^="Search"]');
    const input = host.querySelector<HTMLInputElement>('input[placeholder^="Search trantor"]');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "Palette drill");
      input?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { input?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await act(async () => { await new Promise(r => setTimeout(r, 0)); });
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("board");
    const drawer = host.querySelector('aside[aria-label="Card #77"]');
    expect(drawer).not.toBeNull();
    expect(drawer?.textContent).toContain("Palette drill card");
    takeBoardCard("trantor");
  });
});

// #14513: the shell reopens where the operator left it — the last fleet screen, else the
// active project's remembered lens — and a navigation records where a relaunch must land.
describe("ShellV2 reopen state", () => {
  const screenShown = () => host.querySelector("main")?.getAttribute("data-screen");

  it("reopens on the active project's remembered lens, an old Code lens as the Workspace", async () => {
    overrides.set("project_lens_get", '"code"');
    await mount();
    expect(screenShown()).toBe("workspace");
  });

  it("the last fleet screen wins over the project's lens", async () => {
    mem.set("trantor.v2.screen", "inbox");
    overrides.set("project_lens_get", '"code"');
    await mount();
    expect(screenShown()).toBe("inbox");
  });

  it("an invalid stored lens lands on Dashboard", async () => {
    overrides.set("project_lens_get", '"chat"');
    await mount();
    expect(heading()).toBe("Dashboard");
  });

  it("with no projects it stays on Dashboard and reads no lens", async () => {
    overrides.set("known_projects", []);
    await mount();
    // the Dashboard's own empty state fills the heading; the screen is what must stay.
    expect(screenShown()).toBe("dashboard");
    expect(calls).not.toContain("project_lens_get");
  });

  it("opening a project's lens remembers it per project and retires the fleet key", async () => {
    mem.set("trantor.v2.screen", "inbox");
    await mount();
    await click('nav button[aria-label="trantor"]');
    expect(screenShown()).toBe("workspace");
    expect(mem.has("trantor.v2.screen")).toBe(false);
    expect(ipc.find(c => c.command === "project_lens_set")?.args).toEqual({ project: "trantor", lens: "workspace" });
  });

  it("a fleet navigation is remembered globally", async () => {
    await mount();
    await click('nav button[aria-label="Inbox"]');
    expect(mem.get("trantor.v2.screen")).toBe("inbox");
  });

  it("clicking an inbox-only waiting item opens that item in Inbox (#16266)", async () => {
    const messages = [{ id: 162667, from: "trantor-duty", to: "owner", kind: "ask", project: "trantor-duty", text: "Choose the next step", ts: Date.now() - 13 * 3600_000 }];
    overrides.set("hub_request", { status: 200, body: JSON.stringify({ ...JSON.parse(EMPTY), messages }) });
    await mount();
    expect(host.querySelector("[data-bar-waiting]")?.textContent).toBe("1 waiting");
    await click("[data-bar-waiting]");
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("inbox");
    expect(host.querySelector("main")?.textContent).toContain("1 needs you");
    expect(host.querySelector("main")?.textContent).toContain("Choose the next step");
  });

  it("clicking '1 waiting' in the bottom bar opens the seat's project Workspace and focuses its tab (#16258)", async () => {
    const now = Date.now();
    const peers = [
      { session: "kimi-9:trantor", project: "trantor", online: true, lastSeen: now - 1_000, status: "idle", kind: "agent", llm: "kimi" },
      { session: "glm-5:trantor", project: "trantor", online: true, lastSeen: now - 2_000, status: "done", kind: "agent", llm: "glm" },
      { session: "codex-8:trantor", project: "trantor", online: true, lastSeen: now - 3_000, status: "blocked: needs approval", kind: "agent", llm: "codex" },
    ];
    mockIPC((command, args) => {
      if (command === "orchestrator_states") return {};
      if (command === "known_projects") return ["example-project-c", "trantor"];
      if (command === "hub_for_project") return "http://127.0.0.1:4477";
      if (command === "identity_name") return "owner";
      if (command === "machine_id") return "workstation";
      if (command === "handoff_states") return [];
      if (command === "herdr_seats") return "[]";
      if (command === "subagents_list") return "[]";
      if (command === "local_sessions") return [];
      if (command === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", push: false, commit: true } });
      if (command === "workspace_cli") return JSON.stringify({ agents: [], balances: [] });
      if (command === "plugin:event|listen") return 1;
      if (command === "hub_request") {
        // SAFETY: the hub_request branch receives HubClient requests, which always carry a string path.
        const path = String((args as { path?: string })?.path ?? "");
        if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers }) };
        if (path.startsWith("/inbox")) return { status: 200, body: JSON.stringify({ messages: [{ id: 162666, from: "codex-8:trantor", to: "owner", kind: "ask", project: "trantor", text: "Approval required", ts: now }], cursor: 0 }) };
        return { status: 200, body: EMPTY };
      }
      return null;
    }, { shouldMockEvents: true });

    await mount();
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("dashboard");
    const waitingBtn = host.querySelector<HTMLButtonElement>("[data-bar-waiting]");
    expect(waitingBtn?.textContent).toBe("1 waiting");

    await act(async () => { waitingBtn?.click(); });
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });

    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
    const seatTabs = [...host.querySelectorAll<HTMLElement>('[role="tablist"][aria-label="Seats"] [role="tab"]')];
    expect(seatTabs.map(t => (t.getAttribute("aria-label") ?? "").split(",")[0])).toEqual(["codex-8", "glm-5", "kimi-9"]);
    expect(seatTabs[0]?.getAttribute("aria-selected")).toBe("true");
  });

  it("Cmd-J opens the jump palette across projects, filters, jumps via Cmd-2, ignores text inputs, and closes on Escape (#16259)", async () => {
    const now = Date.now();
    const peers = [
      { session: "kimi-9:trantor", project: "trantor", online: true, lastSeen: now - 1_000, status: "idle", machine: "host-a", kind: "agent", llm: "kimi" },
      { session: "glm-7:trantor", project: "trantor", online: true, lastSeen: now - 2_000, status: "done", machine: "host-b", kind: "agent", llm: "glm" },
      { session: "codex-9:example-project-c", project: "example-project-c", online: true, lastSeen: now - 3_000, status: "blocked: needs approval", machine: "host-b", kind: "agent", llm: "codex" },
    ];
    const tasks = [
      { id: 16259, project: "trantor", title: "Jump palette (Cmd-J)", status: "testing", assignee: "glm-7:trantor", updated: now - 2_000 },
    ];
    mockIPC((command, args) => {
      if (command === "orchestrator_states") return {};
      if (command === "known_projects") return ["example-project-c", "trantor"];
      if (command === "hub_for_project") return "http://127.0.0.1:4477";
      if (command === "identity_name") return "owner";
      if (command === "machine_id") return "host-a";
      if (command === "machine_list") return JSON.stringify({ machines: [] });
      if (command === "handoff_states") return [];
      if (command === "herdr_seats") return "[]";
      if (command === "subagents_list") return "[]";
      if (command === "local_sessions") return [];
      if (command === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", push: false, commit: true } });
      if (command === "workspace_cli") return JSON.stringify({ agents: [], balances: [] });
      if (command === "plugin:event|listen") return 1;
      if (command === "hub_request") {
        // SAFETY: the hub_request branch receives HubClient requests, which always carry a string path.
        const path = String((args as { path?: string })?.path ?? "");
        if (path.startsWith("/peers")) return { status: 200, body: JSON.stringify({ peers }) };
        if (path.startsWith("/tasks")) return { status: 200, body: JSON.stringify({ tasks }) };
        return { status: 200, body: EMPTY };
      }
      return null;
    }, { shouldMockEvents: true });

    await mount();

    // Must not fire inside an ordinary text input.
    const ordinary = document.createElement("input");
    host.append(ordinary);
    ordinary.focus();
    await act(async () => {
      ordinary.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true }));
    });
    expect(document.querySelector("[data-jump-palette]")).toBeNull();
    ordinary.remove();

    // Cmd-J opens the palette ordered needs-you > done > idle across projects.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", metaKey: true, bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(document.querySelector("[data-jump-palette]")).not.toBeNull();
    const rows = () => [...document.querySelectorAll<HTMLElement>("[data-jump-row]")];
    expect(rows().map(r => r.getAttribute("data-jump-row"))).toEqual([
      "codex-9:example-project-c",
      "glm-7:trantor",
      "kimi-9:trantor",
    ]);

    // Typing #16259 filters to glm-7; clearing restores full list.
    const input = document.querySelector<HTMLInputElement>("input[data-jump-palette-input]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "#16259");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rows().map(r => r.getAttribute("data-jump-row"))).toEqual(["glm-7:trantor"]);

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(rows()).toHaveLength(3);

    // Cmd-2 jumps to the second seat (glm-7 in trantor) and focuses its tab in Workspace.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "2", metaKey: true, bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 30)); });
    expect(document.querySelector("[data-jump-palette]")).toBeNull();
    expect(host.querySelector("main")?.getAttribute("data-screen")).toBe("workspace");
    const selectedTab = host.querySelector<HTMLElement>('[role="tablist"][aria-label="Seats"] [role="tab"][aria-selected="true"]');
    expect(selectedTab?.getAttribute("aria-label")).toContain("glm-7");

    // Ctrl-J also opens the palette and Escape closes it.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "j", ctrlKey: true, bubbles: true, cancelable: true }));
    });
    await act(async () => { await new Promise(r => setTimeout(r, 20)); });
    expect(document.querySelector("[data-jump-palette]")).not.toBeNull();
    await act(async () => {
      document.querySelector<HTMLInputElement>("input[data-jump-palette-input]")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.querySelector("[data-jump-palette]")).toBeNull();
  });
});
