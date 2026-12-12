import { describe, expect, it } from "vitest";
import {
  AUTONOMY_DEFAULTS,
  ONBOARDING_FLOW_VERSION,
  ONBOARDING_STEPS,
  RETURNING_ONBOARDING_STEPS,
  isAutonomyStepSatisfied,
  isIdentityStepSatisfied,
  isProjectStepSatisfied,
  isProvidersStepSatisfied,
  isReturningOnboarding,
  resumeStepIndex,
  setupRows,
  shouldShowOnboarding,
  stepsForOnboarding,
} from "./onboardingState";
import type { ProviderStatus } from "../settings/providers/providerStatus";

const provider = (state: ProviderStatus["state"]): ProviderStatus => ({
  provider: "codex", label: "Codex", kind: "windows", connect: "cli-login",
  binary: { name: "codex", installed: true, path: "/usr/bin/codex" },
  auth: { artifact: null, present: state === "connected", mode: null },
  state, reason: "", usage: null, actions: [],
});

describe("shouldShowOnboarding and returning-user offer", () => {
  it("is false while the state has not loaded yet", () => {
    expect(shouldShowOnboarding(null)).toBe(false);
    expect(isReturningOnboarding(null)).toBe(false);
  });

  it("shows new installs and hides completed v2 installs", () => {
    expect(shouldShowOnboarding({ flowVersion: ONBOARDING_FLOW_VERSION, closedAt: null, lastCompletedStep: null })).toBe(true);
    expect(shouldShowOnboarding({ flowVersion: ONBOARDING_FLOW_VERSION, closedAt: 123, lastCompletedStep: "project" })).toBe(false);
  });

  it("offers returning v1 users the tour once, then stays closed once upgraded to v2", () => {
    const returning = { flowVersion: 1, closedAt: 123, lastCompletedStep: "project" };
    expect(isReturningOnboarding(returning)).toBe(true);
    expect(shouldShowOnboarding(returning)).toBe(true);

    const afterClose = { ...returning, flowVersion: ONBOARDING_FLOW_VERSION, closedAt: 456 };
    expect(isReturningOnboarding(afterClose)).toBe(false);
    expect(shouldShowOnboarding(afterClose)).toBe(false);
  });
});

describe("stepsForOnboarding and resumeStepIndex", () => {
  it("gives new installs all 8 steps in order", () => {
    const fresh = { flowVersion: ONBOARDING_FLOW_VERSION, closedAt: null, lastCompletedStep: null };
    expect(stepsForOnboarding(fresh)).toEqual([
      "welcome",
      "setup",
      "providers",
      "crew",
      "machines",
      "autonomy-modes",
      "tour",
      "project",
    ]);
  });

  it("gives returning users only steps 4, 6 and 7 in order", () => {
    const returning = { flowVersion: 1, closedAt: 123, lastCompletedStep: "project" };
    expect(stepsForOnboarding(returning)).toEqual(["crew", "autonomy-modes", "tour"]);
    expect(RETURNING_ONBOARDING_STEPS).toEqual(["crew", "autonomy-modes", "tour"]);
  });

  it("gives forced reopen all 8 steps even from a returning state", () => {
    const returning = { flowVersion: 1, closedAt: 123, lastCompletedStep: "crew" };
    expect(stepsForOnboarding(returning, true)).toEqual([...ONBOARDING_STEPS]);
  });

  it("resumes right after lastCompletedStep and ignores unknown or stale v1 steps", () => {
    expect(resumeStepIndex(ONBOARDING_STEPS, null)).toBe(0);
    expect(resumeStepIndex(ONBOARDING_STEPS, "welcome")).toBe(1);
    expect(resumeStepIndex(ONBOARDING_STEPS, "providers")).toBe(3);
    expect(resumeStepIndex(ONBOARDING_STEPS, "project")).toBe(ONBOARDING_STEPS.length - 1);
    expect(resumeStepIndex(RETURNING_ONBOARDING_STEPS, "autonomy")).toBe(0);
    expect(resumeStepIndex(RETURNING_ONBOARDING_STEPS, "project")).toBe(0);
    expect(resumeStepIndex(RETURNING_ONBOARDING_STEPS, "crew")).toBe(1);
    expect(resumeStepIndex(RETURNING_ONBOARDING_STEPS, "autonomy-modes")).toBe(2);
    expect(resumeStepIndex(ONBOARDING_STEPS, "providers", true)).toBe(0);
  });
});

describe("isProvidersStepSatisfied", () => {
  it("needs at least one connected provider", () => {
    expect(isProvidersStepSatisfied([])).toBe(false);
    expect(isProvidersStepSatisfied([provider("not_logged_in")])).toBe(false);
    expect(isProvidersStepSatisfied([provider("not_logged_in"), provider("connected")])).toBe(true);
  });
});

describe("isIdentityStepSatisfied", () => {
  it("mirrors the hub-pin signal directly", () => {
    expect(isIdentityStepSatisfied(false)).toBe(false);
    expect(isIdentityStepSatisfied(true)).toBe(true);
  });
});

describe("isAutonomyStepSatisfied", () => {
  it("is false when every dial still reads the shipped default", () => {
    expect(isAutonomyStepSatisfied({ ...AUTONOMY_DEFAULTS })).toBe(false);
  });
  it("is true the moment any one dial has moved off default", () => {
    expect(isAutonomyStepSatisfied({ ...AUTONOMY_DEFAULTS, commit: true })).toBe(true);
    expect(isAutonomyStepSatisfied({ ...AUTONOMY_DEFAULTS, harness: "bypass" })).toBe(true);
  });
  it("compares every dial, not just the ones a step's own UI happens to render", () => {
    expect(isAutonomyStepSatisfied({ ...AUTONOMY_DEFAULTS, baton: "auto" })).toBe(true);
  });
});

describe("reset (\"Show onboarding again\")", () => {
  it("reopening clears closedAt and lastCompletedStep at current flowVersion", () => {
    const closed = { flowVersion: ONBOARDING_FLOW_VERSION, closedAt: 1_700_000_000_000, lastCompletedStep: "project" };
    expect(shouldShowOnboarding(closed)).toBe(false);
    const reopened = { ...closed, closedAt: null, lastCompletedStep: null };
    expect(reopened.flowVersion).toBe(ONBOARDING_FLOW_VERSION);
    expect(shouldShowOnboarding(reopened)).toBe(true);
  });
});

describe("isProjectStepSatisfied", () => {
  it("needs at least one known project", () => {
    expect(isProjectStepSatisfied(0)).toBe(false);
    expect(isProjectStepSatisfied(1)).toBe(true);
  });
});

describe("setupRows", () => {
  it("includes a plain reason for Node, trantor CLI and herdr", () => {
    const rows = setupRows({
      node: "v22.1.0", npm: true, trantor: "0.18.99", trantorCompatible: true, trantorMinimum: "0.18.47", herdr: "/usr/local/bin/herdr",
    });
    expect(rows.map(r => r.key)).toEqual(["node", "trantor", "herdr"]);
    for (const row of rows) {
      expect(row.reason.length).toBeGreaterThan(10);
      expect(row.reason).not.toContain("—");
      expect(row.reason).not.toContain("!");
    }
  });
});
