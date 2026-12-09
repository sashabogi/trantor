import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout } from "node:timers/promises";
import { generate, signRequest } from "../../lib/identity.mjs";
import { gitReviewSnapshot, reviewHunkId, reviewHunks } from "../../lib/review-hunks.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const out = fileURLToPath(new URL("../../.agent-bus-out/", import.meta.url));
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "review-"));
const repo = join(dir, "repo");
const seatDir = join(dir, "seat");
const hubDir = join(dir, "hub");
const statePath = join(hubDir, "bus.json");
const project = "review-drill";
const seat = "reviewer";
const owner = { ...generate(), name: "operator", kind: "human" };
const agent = { ...generate(), name: `${seat}:${project}`, kind: "agent" };
const outsider = { ...generate(), name: "outsider:elsewhere", kind: "agent" };
const reader = { ...generate(), name: "reader", kind: "human" };
const approver = { ...generate(), name: "approver", kind: "human" };
const git = (root, args) => execFileSync("git", args, {
  cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
}).trim();
const commit = root => { git(root, ["add", "-A"]); git(root, ["-c", "core.hooksPath=/dev/null", "commit", "-qm", "fixture"]); };
const readSnapshot = () => gitReviewSnapshot(seatDir, { project, seat, base: "integration" });
const reviewPath = `/review?project=${project}&seat=${seat}`;
let hub;
let snapshot;
let reviewed;
let card;
let initialBase;
let lines;

async function api(key, path, payload, expected = 200) {
  const method = payload === undefined ? "GET" : "POST";
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const headers = { "content-type": "application/json" };
  if (key) Object.assign(headers, signRequest(key, { method, path, body }));
  const response = await fetch(hub.base + path, { method, body, headers });
  const result = await response.json();
  assert.equal(response.status, expected, `${path}: ${JSON.stringify(result)}`);
  return result;
}
const decide = (id, action = "approve", extra = {}, expected = 200) => api(owner, "/review/decision", {
  project, seat, tip: snapshot.tip, id, decision: action, ...extra,
}, expected);

async function boot() {
  hub = await startTestHub({ dir: hubDir, env: {
    RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_STORE: "json", RELAY_STATE: statePath,
    RELAY_BOOTSTRAP_TOKEN: "", RELAY_DATABASE_URL: "", POSTGRES_URL: "",
    AGENT_BUS_DIR: hubDir, RELAY_REAP_INTERVAL_MS: "3600000",
  } });
}

function setupRepo() {
  mkdirSync(repo); mkdirSync(hubDir);
  git(repo, ["init", "-q", "--initial-branch=integration"]);
  git(repo, ["config", "user.email", "review@example.test"]);
  git(repo, ["config", "user.name", "Review fixture"]);
  lines = Array.from({ length: 90 }, (_, i) => `original ${i}`);
  writeFileSync(join(repo, "three hunks.txt"), lines.join("\n") + "\n");
  commit(repo);
  initialBase = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["worktree", "add", "-qb", "seat/reviewer", seatDir]);
  for (const i of [10, 40, 70]) lines[i] = `changed ${i}`;
  writeFileSync(join(seatDir, "three hunks.txt"), lines.join("\n") + "\n");
  commit(seatDir);
  writeFileSync(join(repo, "integration-only.txt"), "integration advanced\n");
  commit(repo);
  writeFileSync(statePath, JSON.stringify({ projectMeta: { [project]: { label: "preserved" } } }));
}

try {
  setupRepo();
  await boot();
  for (const key of [owner, agent, outsider]) await api(key, "/enroll", { name: key.name, kind: key.kind });
  const invite = await api(owner, "/invite", { scopes: [{ project, role: "read" }] });
  await api(reader, "/enroll", { name: reader.name, kind: reader.kind, token: invite.token });
  const approvalInvite = await api(owner, "/invite", { scopes: [{ project, role: "approver" }] });
  await api(approver, "/enroll", { name: approver.name, kind: approver.kind, token: approvalInvite.token });

  await test("real worktree snapshot uses the merge base and hashes only path/body", () => {
    snapshot = readSnapshot();
    assert.equal(snapshot.base, initialBase);
    assert.equal(snapshot.tip, git(seatDir, ["rev-parse", "HEAD"]));
    assert.equal(snapshot.hunks.length, 3);
    for (const h of snapshot.hunks) {
      assert.equal(h.path, "three hunks.txt");
      assert.equal(h.id, reviewHunkId(h.path, h.body));
      assert.ok(!h.body.includes("@@"));
    }
    const first = reviewHunks("a", "@@ -1 +1 @@\n-old\n+new\n");
    const moved = reviewHunks("a", "@@ -501 +501 @@ function context\n-old\n+new\n");
    assert.deepEqual(first, moved);
    assert.notEqual(first[0].id, reviewHunks("b", "@@ -1 +1 @@\n-old\n+new\n")[0].id);
  });

  await test("review reads and writes enforce signatures, project scopes and attribution", async () => {
    await api(owner, reviewPath, undefined, 404);
    await api(null, "/review/snapshot", snapshot, 401);
    await api(outsider, "/review/snapshot", snapshot, 403);
    await api(reader, "/review/snapshot", snapshot, 403);
    await api(owner, "/review/snapshot", { ...snapshot, by: agent.name }, 403);
    reviewed = await api(agent, "/review/snapshot", snapshot);
    assert.equal(reviewed.pendingCount, 3);
    assert.equal(reviewed.approvedTip, null);
    assert.equal(reviewed.reapprove, false);
    assert.ok(reviewed.hunks.every(h => h.decision === null));
    await api(null, reviewPath, undefined, 401);
    await api(outsider, reviewPath, undefined, 403);
    assert.deepEqual(await api(reader, reviewPath), reviewed);
    await api(reader, "/review/decision", { project, seat, id: snapshot.hunks[0].id, tip: snapshot.tip, decision: "approve" }, 403);
  });

  await test("bad hashes and malformed snapshots are rejected without overwriting the review", async () => {
    const badHunk = { ...snapshot.hunks[0], body: "+different\n" };
    await api(agent, "/review/snapshot", { ...snapshot, hunks: [badHunk] }, 400);
    await api(agent, "/review/snapshot", { ...snapshot, hunks: [{ ...badHunk, body: "@@ -1 +1 @@\n" }] }, 400);
    await api(agent, "/review/snapshot", { ...snapshot, seat: "__proto__" }, 400);
    await api(agent, "/review/snapshot", { ...snapshot, seat: "reviewer:elsewhere" }, 400);
    assert.deepEqual(await api(owner, reviewPath), reviewed);
  });

  await test("write agents cannot decide; approvers and owners can", async () => {
    const payload = { project, seat, id: snapshot.hunks[0].id, tip: snapshot.tip, decision: "approve" };
    for (const decision of ["approve", "reject", "ask"]) {
      await api(agent, "/review/decision", { ...payload, decision }, 403);
    }
    assert.deepEqual(await api(owner, reviewPath), reviewed);
    reviewed = await api(approver, "/review/decision", payload);
    assert.equal(reviewed.hunks[0].decision.by, approver.name);
    assert.equal(reviewed.hunks[0].decision.action, "approve");
    reviewed = await api(owner, "/review/decision", payload);
    assert.equal(reviewed.hunks[0].decision.by, owner.name);
    assert.equal(reviewed.hunks[0].decision.action, "approve");
  });

  await test("two approvals leave one pending; the final approval records this exact tip", async () => {
    for (const h of snapshot.hunks.slice(0, 2)) reviewed = await decide(h.id);
    assert.equal(reviewed.pendingCount, 1);
    assert.equal(reviewed.approvedTip, null);
    const decision = reviewed.hunks[0].decision;
    assert.equal(decision.action, "approve");
    assert.equal(decision.by, owner.name);
    assert.ok(decision.at > 0);
    reviewed = await decide(snapshot.hunks[2].id);
    assert.equal(reviewed.pendingCount, 0);
    assert.equal(reviewed.approvedTip, snapshot.tip);
    assert.equal(reviewed.reapprove, false);
    assert.deepEqual(await api(agent, "/review/snapshot", snapshot), reviewed);
    assert.deepEqual(await api(owner, reviewPath), reviewed);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), git(repo, ["rev-parse", "integration"]));
    assert.notEqual(git(repo, ["rev-parse", "HEAD"]), snapshot.tip);
  });

  await test("migration and decisions survive a real hub restart", async () => {
    for (let i = 0; i < 100; i++) {
      const persisted = JSON.parse(readFileSync(statePath, "utf8"));
      if (persisted.projectMeta?.[project]?.reviews?.seats?.[seat]?.approvedTip === snapshot.tip) break;
      await setTimeout(25);
    }
    const persisted = JSON.parse(readFileSync(statePath, "utf8"));
    assert.equal(persisted.projectMeta[project].label, "preserved");
    assert.equal(persisted.projectMeta[project].reviews.version, 1);
    assert.equal(persisted.projectMeta[project].reviews.seats[seat].approvedTip, snapshot.tip);
    await hub.stop();
    await boot();
    assert.deepEqual(await api(owner, reviewPath), reviewed);
  });

  await test("a changed hunk becomes pending and clears approval; stale id and tip return current review", async () => {
    const old = snapshot;
    lines[40] = "changed again 40";
    writeFileSync(join(seatDir, "three hunks.txt"), lines.join("\n") + "\n");
    commit(seatDir);
    snapshot = readSnapshot();
    reviewed = await api(agent, "/review/snapshot", snapshot);
    assert.equal(reviewed.pendingCount, 1);
    assert.equal(reviewed.approvedTip, null);
    assert.deepEqual(reviewed.hunks.map(h => h.decision?.action ?? null), ["approve", null, "approve"]);
    const stale = await decide(old.hunks[1].id, "approve", {}, 409);
    assert.deepEqual(stale.review, reviewed);
    const staleTip = await decide(snapshot.hunks[0].id, "approve", { tip: old.tip }, 409);
    assert.deepEqual(staleTip.review, reviewed);
    assert.deepEqual(await api(owner, reviewPath), reviewed);
  });

  await test("reject sends a card/file/hunk contract; ask uses the existing block/reply primitive", async () => {
    card = (await api(owner, "/task", { project, assignee: agent.name, title: "Review fixture", status: "doing", by: owner.name })).task.id;
    const id = snapshot.hunks[1].id;
    await decide(id, "reject", { note: "needs a card" }, 400);
    reviewed = await decide(id, "reject", { card, note: "Use a stable name" });
    assert.equal(reviewed.hunks[1].decision.note, "Use a stable name");
    let messages = (await api(agent, `/inbox?session=${agent.name}&peek=1`)).messages;
    const reject = messages.find(m => m.kind === "contract");
    assert.equal(reject.to, agent.name);
    for (const text of [`#${card}`, snapshot.hunks[1].path, id, "Use a stable name"]) assert.ok(reject.text.includes(text));
    reviewed = await decide(id, "ask", { card, question: "Why was this changed?" });
    assert.equal(reviewed.hunks[1].decision.question, "Why was this changed?");
    messages = (await api(agent, `/inbox?session=${agent.name}&peek=1`)).messages;
    const ask = messages.find(m => m.kind === "ask");
    assert.equal(ask.to, agent.name);
    assert.equal((await api(owner, `/card?project=${project}&id=${card}`)).task.status, "blocked");
    await api(agent, "/send", { project, from: agent.name, to: owner.name, re: ask.id, text: "It corrects the mismatch." });
    assert.equal((await api(owner, `/card?project=${project}&id=${card}`)).task.status, "doing");
    assert.equal((await api(owner, reviewPath)).hunks[1].decision.action, "ask");
    assert.equal(git(seatDir, ["status", "--porcelain"]), "");
    assert.equal(git(seatDir, ["rev-parse", "HEAD"]), snapshot.tip);
  });

  await test("any new commit clears approvedTip even if every hunk id stays unchanged", async () => {
    reviewed = await decide(snapshot.hunks[1].id);
    assert.equal(reviewed.approvedTip, snapshot.tip);
    const old = snapshot;
    git(seatDir, ["-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-qm", "new tip"]);
    snapshot = readSnapshot();
    assert.deepEqual(snapshot.hunks, old.hunks);
    reviewed = await api(agent, "/review/snapshot", snapshot);
    assert.equal(reviewed.pendingCount, 0);
    assert.equal(reviewed.approvedTip, null);
    assert.equal(reviewed.reapprove, true);
    assert.deepEqual(await api(owner, reviewPath), reviewed);
    assert.deepEqual((await decide(snapshot.hunks[0].id, "approve", { tip: old.tip }, 409)).review, reviewed);
  });

  await test("approving any unchanged hunk reapproves the new tip and clears the prompt", async () => {
    reviewed = await api(approver, "/review/decision", {
      project, seat, tip: snapshot.tip, id: snapshot.hunks[2].id, decision: "approve",
    });
    assert.equal(reviewed.pendingCount, 0);
    assert.equal(reviewed.approvedTip, snapshot.tip);
    assert.equal(reviewed.reapprove, false);
    assert.deepEqual(await api(owner, reviewPath), reviewed);
    assert.deepEqual(await api(agent, "/review/snapshot", snapshot), reviewed);
  });

  await test("reviews are isolated by project and seat; removed hunk decisions do not revive", async () => {
    const other = await api(owner, "/review/snapshot", { ...snapshot, seat: "other" });
    assert.equal(other.pendingCount, 3);
    const elsewhere = await api(owner, "/review/snapshot", { ...snapshot, project: "elsewhere" });
    assert.equal(elsewhere.pendingCount, 3);
    assert.deepEqual(await api(owner, reviewPath), reviewed);
    lines[40] = "original 40";
    writeFileSync(join(seatDir, "three hunks.txt"), lines.join("\n") + "\n");
    commit(seatDir);
    snapshot = readSnapshot();
    reviewed = await api(agent, "/review/snapshot", snapshot);
    assert.equal(reviewed.hunks.length, 2);
    lines[40] = "changed again 40";
    writeFileSync(join(seatDir, "three hunks.txt"), lines.join("\n") + "\n");
    commit(seatDir);
    snapshot = readSnapshot();
    reviewed = await api(agent, "/review/snapshot", snapshot);
    assert.equal(reviewed.hunks[1].decision, null);
    assert.equal(reviewed.pendingCount, 1);
  });

  await test("binary or metadata-only changes refuse to produce an incomplete text review", () => {
    writeFileSync(join(seatDir, "binary.bin"), Buffer.from([0, 1, 2, 3]));
    commit(seatDir);
    assert.throws(readSnapshot, /Cannot review non-text change: binary.bin/);
    assert.throws(() => reviewHunks("mode", "diff --git a/mode b/mode\nold mode 100644\nnew mode 100755\n"), /Cannot review non-text/);
  });
} finally {
  await hub?.stop();
  rmSync(dir, { recursive: true, force: true });
}
