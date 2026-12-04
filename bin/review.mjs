#!/usr/bin/env node
// `trantor review publish [--json]`: run from the project checkout, it publishes every seat's
// committed diff against the checkout's branch (the branch `trantor integrate` merges into) to the
// hub, so Mixed mode can decide its hunks (docs/CONTRACT-review.md). It never merges or edits.
import { resolveProject, resolveHub } from "../lib/project.mjs";
import { seatWorktrees, seatAhead, git } from "../lib/integrate.mjs";
import { ownerIdentity } from "../lib/enroll.mjs";
import { publishSeatReview } from "../lib/review-gate.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
if (args[0] !== "publish") {
  console.error("usage: trantor review publish [--json]");
  process.exit(2);
}
const repo = process.cwd();
const project = resolveProject(repo);
const base = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
const hub = resolveHub(project);
const identity = ownerIdentity();
const seats = [];
for (const w of seatWorktrees(project)) {
  const { branch, ahead } = seatAhead(w, base);
  if (!ahead) continue;
  try {
    const review = await publishSeatReview({ hub, identity, project, seat: w.agent, dir: w.dir, base, tip: branch });
    seats.push({ seat: w.agent, tip: review.tip, hunks: review.hunks.length, pending: review.pendingCount });
  } catch (e) {
    seats.push({ seat: w.agent, error: e.message });
  }
}
if (json) console.log(JSON.stringify({ project, base, seats }));
else for (const s of seats) console.log(s.error ? `${s.seat}: ${s.error}` : `${s.seat}: ${s.pending} of ${s.hunks} hunks pending`);
// --json reports per-seat errors in the payload, so the desktop can show each one beside its seat.
process.exit(!json && seats.some(s => s.error) ? 1 : 0);
