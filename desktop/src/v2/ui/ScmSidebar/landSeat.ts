// #14730 Step 4: Developer mode's Land merges one seat's branch into the operator's checkout, behind the CLI's
// gate (lib/git-guard.mjs landingVerdict): the hub's git policy decides, a "review" rule needs every hunk
// approved at the seat's current tip, and the checkout is re-read first.
import type { GitPolicy, SeatReview } from "../../../shared/api/client";
import { scopeBranches, scopeBranchMerge, type GitBranchResult } from "../../screens/Code/scopeGitApi";
import { stillTrue, type SeenCheckout } from "./GitBar";

export type LandClient = {
  gitPolicy: (project: string) => Promise<GitPolicy>;
  review: (project: string, seat: string) => Promise<SeatReview | null>;
};

export type LandOutcome = { landed: true; result: GitBranchResult } | { landed: false; reason: string };

const label = (mode: GitPolicy["mode"]) => mode[0].toUpperCase() + mode.slice(1);

/** A sidebar click is the operator's click, so "click" and "auto" allow it; "review" needs the approved tip. */
export function landVerdict(policy: GitPolicy, review: SeatReview | null, tip: string): string | null {
  const rule = policy.effective.land;
  if (rule !== "review") return null;
  if (review && review.approvedTip === tip) return null;
  const why = !review ? "no review was published for this seat"
    : review.pendingCount > 0 ? `${review.pendingCount} of ${review.hunks.length} hunks pending`
    : "every hunk was approved at an older tip";
  return `${label(policy.mode)} mode: land requires every hunk approved at the current tip (${why})`;
}

const message = (e: Error | string) => (e instanceof Error ? e.message : String(e));

/** Re-read, ask the policy, check the tip, then merge. Every refusal names the mode or the reason. */
export async function landSeat(p: { project: string; seat: string; branch: string; seen: SeenCheckout; client: LandClient }): Promise<LandOutcome> {
  try {
    await stillTrue(p.project, null, p.seen);
  } catch (e) {
    // SAFETY: stillTrue throws an Error naming what moved, or the bridge's error string.
    return { landed: false, reason: message(e as Error | string) };
  }
  let policy: GitPolicy;
  try {
    policy = await p.client.gitPolicy(p.project);
  } catch (e) {
    // SAFETY: the hub client rejects with an Error carrying the status line.
    return { landed: false, reason: `Could not read the project's git policy, so nothing landed: ${message(e as Error | string)}` };
  }
  const list = await scopeBranches(p.project, null);
  const tip = list.branches.find(b => !b.remote && b.name === p.branch)?.sha;
  if (!tip) return { landed: false, reason: `${p.branch} is not a branch in this checkout, so nothing landed` };
  let review: SeatReview | null = null;
  if (policy.effective.land === "review") {
    try {
      review = await p.client.review(p.project, p.seat);
    } catch (e) {
      // SAFETY: as above; an unreadable review refuses, it never becomes an unreviewed landing.
      return { landed: false, reason: `${label(policy.mode)} mode: could not read ${p.seat}'s review, so nothing landed: ${message(e as Error | string)}` };
    }
  }
  const refusal = landVerdict(policy, review, tip);
  if (refusal) return { landed: false, reason: refusal };
  return { landed: true, result: await scopeBranchMerge(p.project, null, p.branch) };
}
