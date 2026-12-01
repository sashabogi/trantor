// projectMeta is already durable in both JSON and Postgres snapshots and delta writes.
export function migrateReviews(state) {
  let changed = false;
  for (const meta of Object.values(state.projectMeta)) {
    if (meta.reviews) continue;
    meta.reviews = { version: 1, seats: {} };
    changed = true;
  }
  return changed;
}

export function readReview(state, project, seat) {
  const review = state.projectMeta[project]?.reviews?.seats[seat];
  return review ? withReapproval(review) : null;
}

function withReapproval(review) {
  return { ...review, reapprove: review.pendingCount === 0 && review.approvedTip === null };
}

export function saveReview(ctx, review) {
  const { project, seat } = review;
  const meta = ctx.state.projectMeta[project] ?? {};
  const reviews = meta.reviews ?? { version: 1, seats: {} };
  ctx.state.projectMeta[project] = {
    ...meta, reviews: { ...reviews, seats: { ...reviews.seats, [seat]: review } },
  };
  ctx.markDirty();
}

export function reconcileReview(previous, snapshot) {
  const decisions = new Map(previous?.hunks.map(h => [h.id, h.decision]) ?? []);
  const hunks = snapshot.hunks.map(h => ({ ...h, decision: decisions.get(h.id) ?? null }));
  const pendingCount = hunks.filter(h => h.decision?.action !== "approve").length;
  const approvedTip = previous?.approvedTip === snapshot.tip && pendingCount === 0
    ? previous.approvedTip : null;
  return withReapproval({ ...snapshot, hunks, pendingCount, approvedTip });
}

export function decideReview(review, input, by, at) {
  const decision = { action: input.decision, by, at };
  if (input.decision === "reject") decision.note = input.note;
  if (input.decision === "ask") decision.question = input.question;
  const hunks = review.hunks.map(h => h.id === input.id ? { ...h, decision } : h);
  const pendingCount = hunks.filter(h => h.decision?.action !== "approve").length;
  const approvedTip = input.decision === "approve" && pendingCount === 0 ? review.tip : null;
  return withReapproval({ ...review, hunks, pendingCount, approvedTip });
}
