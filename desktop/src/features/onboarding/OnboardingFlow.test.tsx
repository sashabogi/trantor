// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OnboardingFlow, type OnboardingFlowDeps, type OnboardingSettingsSection } from "./OnboardingFlow";
import { AUTONOMY_DEFAULTS, ONBOARDING_FLOW_VERSION, type AutonomyResolved, type OnboardingState } from "./onboardingState";
import type { OnboardingApi } from "./onboardingApi";
import type { SetupApi, SetupReport } from "../../shared/api/client";
import type { ProviderAccountsApi, ProviderStatus } from "../settings/providers/providerStatus";

// SAFETY: React's act() reads this flag off globalThis; the cast adds the one key TS does not know.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const providerRow = (state: ProviderStatus["state"]): ProviderStatus => ({
  provider: "codex", label: "Codex", kind: "windows", connect: "cli-login",
  binary: { name: "codex", installed: true, path: "/usr/bin/codex" },
  auth: { artifact: null, present: state === "connected", mode: null },
  state, reason: "", usage: null, actions: state === "connected" ? ["login", "recheck", "remove"] : ["recheck", "remove"],
});

const fakeProviderApi = (providers: ProviderStatus[]): ProviderAccountsApi => ({
  status: vi.fn(async () => ({ available: true as const, providers })),
  login: vi.fn(async () => {}),
  verifyKey: vi.fn(async () => providers[0]),
  saveKey: vi.fn(async () => {}),
  remove: vi.fn(async () => {}),
});

const NEW_INSTALL_STATE: OnboardingState = {
  flowVersion: ONBOARDING_FLOW_VERSION,
  closedAt: null,
  lastCompletedStep: null,
};

const RETURNING_STATE: OnboardingState = {
  flowVersion: 1,
  closedAt: 1_700_000_000_000,
  lastCompletedStep: "autonomy",
};

const fakeOnboardingApi = (initial: OnboardingState = NEW_INSTALL_STATE): OnboardingApi => ({
  get: vi.fn(async () => initial),
  hasHubPin: vi.fn(async () => false),
  setStep: vi.fn(async (step: string) => ({ ...initial, lastCompletedStep: step })),
  close: vi.fn(async () => ({ flowVersion: ONBOARDING_FLOW_VERSION, closedAt: Date.now(), lastCompletedStep: initial.lastCompletedStep })),
  reopen: vi.fn(async () => ({ flowVersion: ONBOARDING_FLOW_VERSION, closedAt: null, lastCompletedStep: null })),
});

const OK_SETUP: SetupReport = { node: "v22.1.0", npm: true, trantor: "0.18.99", trantorCompatible: true, trantorMinimum: "0.18.47", herdr: "/usr/local/bin/herdr" };

const fakeSetupApi = (report: SetupReport): SetupApi => ({
  check: vi.fn(async () => report),
  install: vi.fn(async () => ({ ok: true, cancelled: false, code: 0 })),
  cancel: vi.fn(async () => {}),
  onLine: vi.fn(async () => () => {}),
  hubEnsure: vi.fn(async () => ({ state: "started" as const, detail: null, logPath: "/x/hub.log" })),
});

type Scenario = {
  state?: OnboardingState;
  setup?: SetupReport;
  providers?: ProviderStatus[];
  hasHubPin?: boolean;
  autonomy?: AutonomyResolved;
  projects?: string[];
};

function depsFor({
  state = NEW_INSTALL_STATE,
  setup = OK_SETUP,
  providers = [providerRow("connected")],
  hasHubPin = false,
  autonomy = { ...AUTONOMY_DEFAULTS },
  projects = ["trantor"],
}: Scenario = {}) {
  const api = fakeOnboardingApi(state);
  const providerApi = fakeProviderApi(providers);
  const setupApi = fakeSetupApi(setup);
  api.hasHubPin = vi.fn(async () => hasHubPin);
  const deps: OnboardingFlowDeps = {
    api,
    providerApi,
    knownProjects: vi.fn(async () => projects),
    autonomyResolved: vi.fn(async () => autonomy),
    devRoot: vi.fn(async () => "/Users/test/development"),
    setupApi,
    autonomyDialApi: {
      get: vi.fn(async (project: string | null) => JSON.stringify({
        project,
        resolved: { harness: "prompt", commit: false, push: false, baton: "ask" },
        defaults: { harness: "prompt", commit: false, push: false, baton: "ask" },
        overridden: [],
        path: "/home/u/.agent-bus/autonomy.json",
      })),
      set: vi.fn(async () => "{}"),
    },
  };
  return { deps, api, providerApi, setupApi };
}

describe("OnboardingFlow", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  });

  const mount = async (
    deps: OnboardingFlowDeps,
    opts: {
      project?: string;
      onClose?: (project?: string) => void;
      onOpenSettings?: (section: OnboardingSettingsSection) => void;
      onCliInstalled?: () => void;
      forced?: boolean;
    } = {},
  ) => {
    const onClose = opts.onClose ?? vi.fn();
    await act(async () => {
      root.render(
        <OnboardingFlow
          me="owner@laptop"
          project={opts.project ?? "trantor"}
          onClose={onClose}
          onOpenSettings={opts.onOpenSettings}
          onCliInstalled={opts.onCliInstalled}
          forced={opts.forced ?? false}
          deps={deps}
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    return onClose;
  };

  const buttonByText = (text: string) =>
    [...host.querySelectorAll("button")].find(b => b.textContent?.trim().includes(text));
  const primaryButton = () =>
    [...host.querySelectorAll("button")].find(b => {
      const label = b.textContent?.trim() ?? "";
      return label.startsWith("Continue") || label.startsWith("Done") || label.startsWith("Skip for now");
    });
  const clickButton = async (btn: HTMLButtonElement | undefined) => {
    await act(async () => {
      btn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const rowOf = (key: string) => host.querySelector<HTMLElement>(`[data-setup-row="${key}"]`);
  const btnIn = (el: ParentNode | null, text: string) =>
    [...(el?.querySelectorAll("button") ?? [])].find(b => b.textContent?.includes(text));

  it("walks new installs through all 8 steps in exact order, persists progress and finishes on the chosen project", async () => {
    const { deps, api } = depsFor({ projects: ["alpha", "trantor"] });
    const onClose = await mount(deps, { project: "trantor" });

    const expected: Array<[string, string]> = [
      ["1 / 8", "Welcome"],
      ["2 / 8", "Check your setup"],
      ["3 / 8", "Connect providers"],
      ["4 / 8", "How the crew works"],
      ["5 / 8", "Machines, hub and phone"],
      ["6 / 8", "Autonomy and git modes"],
      ["7 / 8", "Tour"],
      ["8 / 8", "Start a project"],
    ];

    for (let i = 0; i < expected.length; i++) {
      const [counter, heading] = expected[i];
      expect(host.textContent).toContain(counter);
      expect(host.textContent).toContain(heading);
      expect(buttonByText("Back")).toBeDefined();
      expect(buttonByText("Skip tour")).toBeDefined();
      if (i === 0) expect(buttonByText("Back")?.hasAttribute("disabled")).toBe(true);
      else expect(buttonByText("Back")?.hasAttribute("disabled")).toBe(false);

      if (i === expected.length - 1) {
        await clickButton(buttonByText("alpha"));
      }
      await clickButton(primaryButton());
    }

    expect(api.setStep).toHaveBeenNthCalledWith(1, "welcome");
    expect(api.setStep).toHaveBeenNthCalledWith(2, "setup");
    expect(api.setStep).toHaveBeenNthCalledWith(3, "providers");
    expect(api.setStep).toHaveBeenNthCalledWith(4, "crew");
    expect(api.setStep).toHaveBeenNthCalledWith(5, "machines");
    expect(api.setStep).toHaveBeenNthCalledWith(6, "autonomy-modes");
    expect(api.setStep).toHaveBeenNthCalledWith(7, "tour");
    expect(api.setStep).toHaveBeenNthCalledWith(8, "project");
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("alpha");
  });

  it("shows returning v1 users only steps 4, 6 and 7 in order and ignores stale v1 lastCompletedStep", async () => {
    const { deps, api } = depsFor({ state: RETURNING_STATE, projects: ["trantor"] });
    const onClose = await mount(deps);

    expect(host.textContent).toContain("1 / 3");
    expect(host.textContent).toContain("How the crew works");
    expect(host.textContent).toContain("One card, one branch");
    await clickButton(primaryButton());

    expect(host.textContent).toContain("2 / 3");
    expect(host.textContent).toContain("Autonomy and git modes");
    expect(host.textContent).toContain("Orchestrator");
    expect(host.textContent).toContain("Mixed");
    expect(host.textContent).toContain("Developer");
    await clickButton(primaryButton());

    expect(host.textContent).toContain("3 / 3");
    expect(host.textContent).toContain("Tour");
    expect(host.textContent).toContain("Update CLI");
    await clickButton(primaryButton());

    expect(api.setStep).toHaveBeenNthCalledWith(1, "crew");
    expect(api.setStep).toHaveBeenNthCalledWith(2, "autonomy-modes");
    expect(api.setStep).toHaveBeenNthCalledWith(3, "tour");
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("trantor");
  });

  it("resumes from lastCompletedStep for both new installs and returning users", async () => {
    const fresh = depsFor({ state: { ...NEW_INSTALL_STATE, lastCompletedStep: "providers" } });
    await mount(fresh.deps);
    expect(host.textContent).toContain("4 / 8");
    expect(host.textContent).toContain("How the crew works");
    expect(buttonByText("Back")?.hasAttribute("disabled")).toBe(false);

    const returningMid = depsFor({ state: { flowVersion: 1, closedAt: 100, lastCompletedStep: "crew" } });
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount(returningMid.deps);
    expect(host.textContent).toContain("2 / 3");
    expect(host.textContent).toContain("Autonomy and git modes");
  });

  it("supports Back on every step and Skip tour from any step", async () => {
    const { deps, api } = depsFor();
    const onClose = await mount(deps);

    expect(host.textContent).toContain("1 / 8");
    expect(buttonByText("Back")?.hasAttribute("disabled")).toBe(true);

    await clickButton(primaryButton());
    expect(host.textContent).toContain("2 / 8");
    expect(host.textContent).toContain("Check your setup");

    await clickButton(buttonByText("Back"));
    expect(host.textContent).toContain("1 / 8");
    expect(host.textContent).toContain("Welcome");

    await clickButton(buttonByText("Skip tour"));
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("trantor");
  });

  it("step 5 links to Settings > Machines and Settings > Phone instead of duplicating them", async () => {
    const { deps, api } = depsFor({ state: { ...NEW_INSTALL_STATE, lastCompletedStep: "crew" } });
    const onOpenSettings = vi.fn();
    await mount(deps, { onOpenSettings });

    expect(host.textContent).toContain("5 / 8");
    expect(host.textContent).toContain("Machines, hub and phone");
    expect(host.querySelector("input")).toBeNull();
    await clickButton(buttonByText("Open Settings > Machines"));
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(onOpenSettings).toHaveBeenCalledWith("machines");

    const second = depsFor({ state: { ...NEW_INSTALL_STATE, lastCompletedStep: "crew" } });
    const onOpenPhone = vi.fn();
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount(second.deps, { onOpenSettings: onOpenPhone });
    await clickButton(buttonByText("Open Settings > Phone"));
    expect(second.api.close).toHaveBeenCalledTimes(1);
    expect(onOpenPhone).toHaveBeenCalledWith("phone");
  });

  it("step 6 reuses machine-wide autonomy controls including handoff mode without project tabs", async () => {
    const many = ["ANE", "CSS", "example-project-a", "example-project-b", "aria", "trantor"];
    const { deps } = depsFor({
      state: { ...NEW_INSTALL_STATE, lastCompletedStep: "machines" },
      projects: many,
    });
    await mount(deps);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const labels = [...host.querySelectorAll("button")].map(b => b.textContent?.trim());
    expect(labels).not.toContain("every project");
    for (const p of many) expect(labels).not.toContain(p);
    expect(host.textContent).toContain("Handoff mode");
    expect(host.textContent).toContain("Automatic");
    expect(host.textContent).toContain("Overseer ladder");
    expect(host.textContent).toContain("Orchestrator");
    expect(host.textContent).toContain("Mixed");
    expect(host.textContent).toContain("Developer");
  });

  it("gates Continue on step 3 until a provider is connected, while Back and Skip tour stay enabled", async () => {
    const { deps } = depsFor({
      state: { ...NEW_INSTALL_STATE, lastCompletedStep: "setup" },
      providers: [providerRow("not_logged_in")],
    });
    await mount(deps);

    expect(host.textContent).toContain("Connect providers");
    expect(primaryButton()?.hasAttribute("disabled")).toBe(true);
    expect(buttonByText("Back")?.hasAttribute("disabled")).toBe(false);
    expect(buttonByText("Skip tour")?.hasAttribute("disabled")).toBe(false);
  });

  it("gates Done on step 8 when there are no projects yet", async () => {
    const { deps } = depsFor({
      state: { ...NEW_INSTALL_STATE, lastCompletedStep: "tour" },
      projects: [],
    });
    await mount(deps, { project: "" });

    expect(host.textContent).toContain("Start a project");
    expect(primaryButton()?.textContent).toContain("Done");
    expect(primaryButton()?.hasAttribute("disabled")).toBe(true);
    expect(buttonByText("Skip tour")?.hasAttribute("disabled")).toBe(false);
  });

  it("forced reopen shows all 8 steps from Welcome even when returning or partially completed", async () => {
    const { deps, api } = depsFor({
      state: RETURNING_STATE,
      hasHubPin: true,
      autonomy: { ...AUTONOMY_DEFAULTS, commit: true },
      projects: ["trantor"],
    });
    const onClose = await mount(deps, { forced: true });

    expect(api.close).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(host.textContent).toContain("1 / 8");
    expect(host.textContent).toContain("Welcome");
    for (let i = 0; i < 8; i++) await clickButton(primaryButton());
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledWith("trantor");
  });

  it("setup step shows plain reasons and handles missing, outdated, no-Node, install success and install failure", async () => {
    const { deps } = depsFor({ state: { ...NEW_INSTALL_STATE, lastCompletedStep: "welcome" } });
    await mount(deps);
    for (const k of ["node", "trantor", "herdr"]) expect(rowOf(k)?.dataset.status, k).toBe("ok");
    expect(rowOf("node")?.textContent).toContain("Runs the local hub");
    expect(rowOf("trantor")?.textContent).toContain("crew runner");
    expect(rowOf("herdr")?.textContent).toContain("terminal panes");
    expect(btnIn(rowOf("trantor"), "Install")).toBeUndefined();

    const outdated = depsFor({
      state: { ...NEW_INSTALL_STATE, lastCompletedStep: "welcome" },
      setup: { ...OK_SETUP, trantor: "0.18.1", trantorCompatible: false },
    });
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount(outdated.deps);
    expect(rowOf("trantor")?.dataset.status).toBe("outdated");
    expect(rowOf("trantor")?.textContent).toContain("0.18.47");
    expect(btnIn(rowOf("trantor"), "Update")).toBeDefined();
    expect(primaryButton()?.textContent).toContain("Skip for now");
    expect(primaryButton()?.hasAttribute("disabled")).toBe(false);

    const noNode = depsFor({
      state: { ...NEW_INSTALL_STATE, lastCompletedStep: "welcome" },
      setup: { ...OK_SETUP, node: null, npm: false, trantor: null, trantorCompatible: false },
    });
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount(noNode.deps);
    expect(rowOf("node")?.textContent).toContain("nodejs.org");
    expect(btnIn(rowOf("trantor"), "Install")).toBeUndefined();

    const installOk = depsFor({
      state: { ...NEW_INSTALL_STATE, lastCompletedStep: "welcome" },
      setup: { ...OK_SETUP, trantor: null, trantorCompatible: false },
    });
    const onCliInstalled = vi.fn();
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount(installOk.deps, { onCliInstalled });
    await act(async () => { btnIn(rowOf("trantor"), "Install")?.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(installOk.setupApi.install).toHaveBeenCalledWith("trantor");
    expect(onCliInstalled).toHaveBeenCalledTimes(1);
    expect(installOk.setupApi.check).toHaveBeenCalledTimes(2);

    const installFail = depsFor({
      state: { ...NEW_INSTALL_STATE, lastCompletedStep: "welcome" },
      setup: { ...OK_SETUP, herdr: null },
    });
    installFail.setupApi.install = vi.fn(async () => ({ ok: false, cancelled: false, code: 2 }));
    await act(async () => { root.unmount(); root = createRoot(host); });
    await mount(installFail.deps);
    await act(async () => { btnIn(rowOf("herdr"), "Install")?.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("failed");
  });

  it("explanatory steps use plain copy with no em dashes, exclamation marks or fake controls", async () => {
    const { deps } = depsFor();
    await mount(deps);
    const explanatoryIndices = new Set([0, 3, 4, 6]);
    for (let i = 0; i < 8; i++) {
      if (explanatoryIndices.has(i)) {
        const text = host.textContent ?? "";
        expect(text).not.toContain("—");
        expect(text).not.toContain("!");
        expect(host.querySelector("input, select, textarea")).toBeNull();
      }
      if (i < 7) await clickButton(primaryButton());
    }
  });
});
