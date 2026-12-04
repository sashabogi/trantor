// The integrate side of per-hunk review (docs/CONTRACT-review.md rule 5): a seat under review merges
// only when its current tip is the tip every hunk was approved at. The hub owns the decisions; this
// file publishes the seat's current diff (rule 2 drops decisions on changed hunks) and reads the
// verdict back. It never merges, stages or edits anything itself.
import { gitReviewSnapshot } from "./review-hunks.mjs";
import { reconcileReview } from "../hub/review-store.mjs";
import { sfetch } from "./signed-fetch.mjs";

/** Why a reviewed seat may or may not merge at `tip`. A seat with no review is not gated. */
export function reviewVerdict(review, tip) {
  if (!review) return { reviewed: false, merge: true, reason: "not under review" };
  if (review.approvedTip && review.approvedTip === tip) {
    return { reviewed: true, merge: true, reason: `all ${review.hunks.length} hunks approved` };
  }
  const total = review.hunks.length;
  if (review.pendingCount > 0) {
    return { reviewed: true, merge: false, pending: review.pendingCount, reason: `${review.pendingCount} of ${total} hunks pending` };
  }
  return { reviewed: true, merge: false, pending: 0, reason: "every hunk was approved at an older tip; approve one again at this tip" };
}

const refused = reason => ({ reviewed: true, merge: false, reason });

// A dry run (`publish` false) computes the verdict locally instead of writing the snapshot.
// An unreadable review refuses the merge: a hub outage must not become an unreviewed landing.
export async function checkSeatReview({ hub, identity, project, seat, dir, base, tip = "HEAD", publish = true, fetchImpl = sfetch }) {
  const path = `/review?project=${encodeURIComponent(project)}&seat=${encodeURIComponent(seat)}`;
  let current;
  try {
    const res = await fetchImpl(hub + path, { signal: AbortSignal.timeout(10000) }, identity);
    if (res.status === 404) return reviewVerdict(null);
    if (!res.ok) return refused(`review unreadable (HTTP ${res.status})`);
    current = await res.json();
  } catch (e) {
    return refused(`review unreadable (${e.message})`);
  }
  let snapshot;
  try { snapshot = gitReviewSnapshot(dir, { project, seat, base, tip }); }
  catch (e) { return refused(`cannot read the seat's diff (${e.message})`); }
  if (!publish) return reviewVerdict(reconcileReview(current, snapshot), snapshot.tip);
  try {
    const body = JSON.stringify(snapshot);
    const res = await fetchImpl(`${hub}/review/snapshot`, {
      method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(10000),
    }, identity);
    if (!res.ok) return refused(`review snapshot refused (HTTP ${res.status})`);
    return reviewVerdict(await res.json(), snapshot.tip);
  } catch (e) {
    return refused(`review snapshot failed (${e.message})`);
  }
}

// Mixed mode (#14621 step 2): put a seat under review, or refresh its review, by publishing its
// current committed diff whether or not the hub has seen it before. Same snapshot code as
// integrate, so the hunk ids the operator decides on are the ids integrate checks.
export async function publishSeatReview({ hub, identity, project, seat, dir, base, tip = "HEAD", fetchImpl = sfetch }) {
  const snapshot = gitReviewSnapshot(dir, { project, seat, base, tip });
  const res = await fetchImpl(`${hub}/review/snapshot`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(snapshot), signal: AbortSignal.timeout(10000),
  }, identity);
  if (!res.ok) throw new Error(`review snapshot refused (HTTP ${res.status})`);
  return res.json();
}
