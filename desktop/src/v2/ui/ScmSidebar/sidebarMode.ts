// Every mode stages and commits in the project checkout. Developer also works on local seats.
import type { Mode } from "../../shell/shellMode";
import type { GitPolicyState } from "../../gitPolicy";
import { isWorktreeScope } from "../../screens/Code/scopeGitApi";

export type SidebarLayout = {
  /** stage, unstage and commit. Discard also checks the checkout policy. */
  staging: boolean;
  /** pull, push, branch create and switch, per-hunk staging and a Land button per seat */
  manualGit: boolean;
  /** seats with hunks waiting on the operator lead the column */
  reviewFirst: boolean;
};

export const SIDEBAR_LAYOUT = {
  orchestrator: { staging: true, manualGit: false, reviewFirst: false },
  mixed: { staging: true, manualGit: false, reviewFirst: true },
  developer: { staging: true, manualGit: true, reviewFirst: false },
} as const satisfies Record<Mode, SidebarLayout>;

export function sidebarLayout(mode: Mode, scope: string | null = null): SidebarLayout {
  const layout = SIDEBAR_LAYOUT[mode];
  return scope === null ? layout : { ...layout, staging: layout.manualGit && !isWorktreeScope(scope) };
}

// Land per seat (#14728): Developer always has it; a hub-confirmed "click" land rule offers it in any
// mode, or a click-only override would leave nobody able to land. Until the hub answers, the mode decides.
export function landOffered(layout: SidebarLayout, policy: Pick<GitPolicyState, "source" | "effective">): boolean {
  return layout.manualGit || (policy.source === "hub" && policy.effective.land === "click");
}

export type PendingSeat = { seat: string; pending: number };

/** Seats with pending hunks, most pending first; a tie keeps the order the seats came in. */
export function pendingFirst(seats: readonly string[], pending: Readonly<Record<string, number>>): PendingSeat[] {
  return seats
    .map((seat, index) => ({ seat, pending: pending[seat] ?? 0, index }))
    .filter(row => row.pending > 0)
    .sort((a, b) => b.pending - a.pending || a.index - b.index)
    .map(({ seat, pending: count }) => ({ seat, pending: count }));
}
