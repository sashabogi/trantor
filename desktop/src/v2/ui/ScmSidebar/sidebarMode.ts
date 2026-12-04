// What the source control sidebar offers in each mode (#14730, docs/CONTRACT-git-control.md "Sidebar
// per mode"): the mode decides who may change the operator's checkout, so only Developer shows the
// controls that change it. Orchestrator is an activity view; Mixed puts seats waiting on review first.
import type { Mode } from "../../shell/shellMode";

export type SidebarLayout = {
  /** stage, unstage, discard and the commit box */
  staging: boolean;
  /** pull, push, branch create and switch, per-hunk staging and a Land button per seat */
  manualGit: boolean;
  /** seats with hunks waiting on the operator lead the column */
  reviewFirst: boolean;
};

export const SIDEBAR_LAYOUT = {
  orchestrator: { staging: false, manualGit: false, reviewFirst: false },
  mixed: { staging: false, manualGit: false, reviewFirst: true },
  developer: { staging: true, manualGit: true, reviewFirst: false },
} as const satisfies Record<Mode, SidebarLayout>;

export const sidebarLayout = (mode: Mode): SidebarLayout => SIDEBAR_LAYOUT[mode];

export type PendingSeat = { seat: string; pending: number };

/** Seats with pending hunks, most pending first; a tie keeps the order the seats came in. */
export function pendingFirst(seats: readonly string[], pending: Readonly<Record<string, number>>): PendingSeat[] {
  return seats
    .map((seat, index) => ({ seat, pending: pending[seat] ?? 0, index }))
    .filter(row => row.pending > 0)
    .sort((a, b) => b.pending - a.pending || a.index - b.index)
    .map(({ seat, pending: count }) => ({ seat, pending: count }));
}
