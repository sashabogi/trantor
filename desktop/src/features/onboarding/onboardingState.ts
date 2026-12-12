import type { ProviderStatus } from "../settings/providers/providerStatus";
import type { SetupReport } from "../../shared/api/client";

export const ONBOARDING_FLOW_VERSION = 2;

export type OnboardingState = {
  flowVersion: number;
  closedAt: number | null;
  lastCompletedStep: string | null;
};

export const ONBOARDING_STEPS = [
  "welcome",
  "setup",
  "providers",
  "crew",
  "machines",
  "autonomy-modes",
  "tour",
  "project",
] as const;

export type OnboardingStep = (typeof ONBOARDING_STEPS)[number];

export const RETURNING_ONBOARDING_STEPS: readonly OnboardingStep[] = [
  "crew",
  "autonomy-modes",
  "tour",
];

export function isReturningOnboarding(state: OnboardingState | null): boolean {
  return state !== null && state.closedAt !== null && state.flowVersion < ONBOARDING_FLOW_VERSION;
}

export function shouldShowOnboarding(state: OnboardingState | null): boolean {
  return state !== null && (state.closedAt === null || isReturningOnboarding(state));
}

export function stepsForOnboarding(state: OnboardingState | null, forced = false): OnboardingStep[] {
  if (!forced && isReturningOnboarding(state)) return [...RETURNING_ONBOARDING_STEPS];
  return [...ONBOARDING_STEPS];
}

export function resumeStepIndex(
  steps: readonly OnboardingStep[],
  lastCompletedStep: string | null,
  forced = false,
): number {
  if (forced || !lastCompletedStep || steps.length === 0) return 0;
  const idx = steps.findIndex(step => step === lastCompletedStep);
  if (idx === -1) return 0;
  return Math.min(idx + 1, steps.length - 1);
}

export function isProvidersStepSatisfied(providers: ProviderStatus[]): boolean {
  return providers.some(p => p.state === "connected");
}

export function isIdentityStepSatisfied(hasHubPin: boolean): boolean {
  return hasHubPin;
}

export const AUTONOMY_DEFAULTS = {
  harness: "prompt",
  commit: false,
  push: false,
  deploy: false,
  swapDeadSeat: true,
  retryFailedTurn: true,
  baton: "ask",
} as const;

export type AutonomyResolved = { [K in keyof typeof AUTONOMY_DEFAULTS]: string | boolean };

export function isAutonomyStepSatisfied(resolved: AutonomyResolved): boolean {
  // SAFETY: Object.keys returns string[]; AUTONOMY_DEFAULTS and AutonomyResolved share the same keys.
  const dials = Object.keys(AUTONOMY_DEFAULTS) as (keyof AutonomyResolved)[];
  return dials.some(key => resolved[key] !== AUTONOMY_DEFAULTS[key]);
}

export function isProjectStepSatisfied(projectCount: number): boolean {
  return projectCount > 0;
}

export type SetupRow = {
  key: "node" | "trantor" | "herdr";
  label: string;
  reason: string;
  status: "ok" | "missing" | "outdated";
  detail: string;
  install: "trantor" | "herdr" | null;
  hint: string | null;
};

export function setupRows(r: SetupReport): SetupRow[] {
  const nodeRow: SetupRow = r.node
    ? {
        key: "node",
        label: "Node",
        reason: "Runs the local hub and the trantor CLI.",
        status: "ok",
        detail: r.node,
        install: null,
        hint: null,
      }
    : {
        key: "node",
        label: "Node",
        reason: "Runs the local hub and the trantor CLI.",
        status: "missing",
        detail: "not found",
        install: null,
        hint: "Install Node from nodejs.org, then Retry.",
      };
  const canNpm = r.node !== null && r.npm;
  const cli: SetupRow = !r.trantor
    ? {
        key: "trantor",
        label: "trantor CLI",
        reason: "Runs the hub, crew runner, worktrees and board commands.",
        status: "missing",
        detail: "not installed",
        install: canNpm ? "trantor" : null,
        hint: canNpm ? null : "Install Node from nodejs.org first.",
      }
    : !r.trantorCompatible
      ? {
          key: "trantor",
          label: "trantor CLI",
          reason: "Runs the hub, crew runner, worktrees and board commands.",
          status: "outdated",
          detail: `${r.trantor}, this app needs ${r.trantorMinimum} or newer`,
          install: canNpm ? "trantor" : null,
          hint: canNpm ? null : "Install Node from nodejs.org first.",
        }
      : {
          key: "trantor",
          label: "trantor CLI",
          reason: "Runs the hub, crew runner, worktrees and board commands.",
          status: "ok",
          detail: r.trantor,
          install: null,
          hint: null,
        };
  const herdr: SetupRow = r.herdr
    ? {
        key: "herdr",
        label: "herdr",
        reason: "Hosts live terminal panes for the orchestrator and local crew seats.",
        status: "ok",
        detail: r.herdr,
        install: null,
        hint: null,
      }
    : {
        key: "herdr",
        label: "herdr",
        reason: "Hosts live terminal panes for the orchestrator and local crew seats.",
        status: "missing",
        detail: "not installed",
        install: "herdr",
        hint: null,
      };
  return [nodeRow, cli, herdr];
}

export function isSetupStepSatisfied(r: SetupReport): boolean {
  return setupRows(r).every(row => row.status === "ok");
}
