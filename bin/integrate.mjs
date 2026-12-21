#!/usr/bin/env node
// `trantor integrate` — collect the crew's work, prove it, ship it.
// The steps are the ones the orchestrator already performs by hand. The dials decide how far it is
// allowed to go on its own, and every stop says which dial stopped it, so "why didn't it push"
// always has an answer.
import { resolveProject, resolveHub } from "../lib/project.mjs";
import { resolveAutonomy } from "../lib/autonomy.mjs";
import { seatWorktrees, commitSeatWork, seatAhead, mergeSeat, verify, git } from "../lib/integrate.mjs";
import { recordHarvest } from "../lib/harvest.mjs";
import { ownerIdentity } from "../lib/enroll.mjs";
import { readGitPolicy, cacheGitPolicy, checkoutRole, installGitGuard, landingVerdict } from "../lib/git-guard.mjs";
import { checkSeatReview, publishSeatReview } from "../lib/review-gate.mjs";

const D = "\x1b[2m", B = "\x1b[1m", G = "\x1b[32m", Y = "\x1b[33m", RED = "\x1b[31m", R = "\x1b[0m";
const args = process.argv.slice(2);
const dry = args.includes("--dry-run");
const repo = process.cwd();
const project = resolveProject(repo);
const a = resolveAutonomy(project);
const hub = resolveHub(project);
const identity = ownerIdentity();
const role = checkoutRole(repo);
const requiresLandingPolicy = role !== "seat" && role !== "integration";
const policy = await readGitPolicy({ hub, identity, project });
if (requiresLandingPolicy) {
  if (!dry) { installGitGuard(repo, project); cacheGitPolicy(repo, project, policy); }
  for (const action of ["land", "integrate"]) {
    if (policy.effective[action] !== "click") continue;
    console.error(landingVerdict(policy, { action }).reason);
    process.exit(1);
  }
}

console.log(`${B}integrate${R} · ${project}   ${D}commit=${a.commit ? "on" : "off"} push=${a.push ? "on" : "off"} deploy=${a.deploy ? "on" : "off"}${R}`);

const base = git(repo, ["rev-parse", "--abbrev-ref", "HEAD"]);
const seats = seatWorktrees(project);
if (!seats.length) {
  console.log(`${D}no seat worktrees for ${project} — nothing to integrate${R}`);
  process.exit(0);
}

// 1. Each seat's uncommitted work becomes a commit AUTHORED TO THAT SEAT, so git blame stays a
//    truthful answer to "who wrote this" once integration stops being manual.
let blocked = false;
for (const w of seats) {
  const dirty = git(w.dir, ["status", "--porcelain"]);
  if (!dirty) { console.log(`  ${D}${w.agent}: clean${R}`); continue; }
  if (!a.commit) {
    console.log(`  ${Y}${w.agent}: has uncommitted work, and commit is off${R} ${D}(trantor autonomy set commit on)${R}`);
    blocked = true;
    continue;
  }
  if (dry) { console.log(`  ${D}[dry] would commit ${dirty.split("\n").length} file(s) as ${w.agent}${R}`); continue; }
  const r = commitSeatWork(w);
  console.log(`  ${G}${w.agent}: committed ${r.sha}${R}`);
}

// Review is tied to the seat tip; a changed tip must be reviewed again before landing.
const merged = [];
for (const w of seats) {
  const { branch, ahead } = seatAhead(w, base);
  if (!ahead) continue;
  const tip = git(w.dir, ["rev-parse", branch]);
  let review = { reviewed: false, merge: true };
  if (requiresLandingPolicy) {
    const required = policy.effective.land === "review" || policy.effective.integrate === "review";
    if (required && !dry) await publishSeatReview({ hub, identity, project, seat: w.agent, dir: w.dir, base, tip });
    review = await checkSeatReview({ hub, identity, project, seat: w.agent, dir: w.dir, base, tip, publish: !dry });
    if (required && !review.reviewed) review = { merge: false, reason: "Mixed mode: review required at the current tip" };
    review = { ...review, tip };
  }
  if (!review.merge) {
    console.log(`  ${Y}${w.agent}: skipped, ${review.reason}${R}`);
    continue;
  }
  if (review.reviewed) console.log(`  ${D}${w.agent}: ${review.reason}${R}`);
  if (dry) { console.log(`  ${D}[dry] would merge ${branch} (${ahead} commit(s))${R}`); merged.push(branch); continue; }
  const current = await readGitPolicy({ hub, identity, project });
  if (requiresLandingPolicy) cacheGitPolicy(repo, project, current);
  const m = mergeSeat(repo, tip, { policy: current, review, action: "integrate" });
  if (m.refused) {
    console.log(`  ${Y}${branch}: ${m.detail}${R}`);
    blocked = true;
    continue;
  }
  if (m.conflict) {
    console.log(`  ${RED}${branch}: CONFLICT — left untouched${R}\n${D}${m.detail}${R}`);
    blocked = true;
    continue;
  }
  if (m.merged) {
    console.log(`  ${G}merged ${branch} (${ahead} commit(s))${R}`);
    merged.push(branch);
    // #7748: the receipt `trantor sync` reads later; a merge keeps the seat shas, so this one is
    // the seat tip -> the merge commit.
    try { recordHarvest(project, { seat: git(w.dir, ["rev-parse", branch]), main: git(repo, ["rev-parse", "HEAD"]), branch, by: "integrate" }); }
    catch (e) { console.log(`  ${Y}${branch}: receipt not written (${e.message})${R}`); }
  }
}

if (blocked) {
  console.log(`\n${Y}stopping here — resolve the above before anything ships${R}`);
  process.exit(1);
}
if (!merged.length && !dry) {
  console.log(`${D}nothing new to integrate${R}`);
  process.exit(0);
}

// 3. Proof. This gate ignores the dial on purpose: unverified work does not leave the machine,
//    whatever the operator turned on.
if (dry) { console.log(`${D}[dry] would verify, then push=${a.push}${R}`); process.exit(0); }
console.log(`\n${D}verifying…${R}`);
const v = await verify(repo);
if (!v.ok) {
  console.log(`${RED}verify FAILED (${v.cmd}) — not pushing${R}\n${D}${v.tail}${R}`);
  process.exit(1);
}
console.log(`${G}verified (${v.cmd})${R}`);
if (v.deploy) console.log(v.deploy.line);

// 4. Ship.
if (!a.push) {
  console.log(`${D}push is off — integrated and verified locally (trantor autonomy set push on)${R}`);
  process.exit(0);
}
const shippingPolicy = await readGitPolicy({ hub, identity, project });
if (shippingPolicy.effective.push !== "autonomy") {
  console.log(`${Y}${shippingPolicy.mode} mode: push from the sidebar${R}`);
  process.exit(1);
}
git(repo, ["push"]);
console.log(`${G}pushed ${base}${R}`);
if (a.deploy) console.log(`${D}deploy is on, but this project has no deploy step wired here yet${R}`);
