// #14621: `trantor integrate` respects per-hunk review (docs/CONTRACT-review.md rule 5) against a
// real seat worktree and signed hub; `trantor review publish`, which Mixed mode runs, puts the seat
// under review with the same hunk ids. A pending hunk skips the seat with its count, the last
// approval merges it with a receipt, and a commit to an approved hunk makes it pending again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, signRequest } from "../../lib/identity.mjs";
import { checkSeatReview, reviewVerdict } from "../../lib/review-gate.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { drillEnv } from "../drill-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const out = join(ROOT, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "ir-"));
const project = "intrev";
const seat = "reviewer";
const repo = join(dir, project);
const bus = join(dir, "bus");
const seatDir = join(bus, "worktrees", project, seat);
const hubDir = join(dir, "hub");
const owner = { ...generate(), name: "operator", kind: "human", createdAt: Date.now() };
const git = (root, args) => execFileSync("git", args, {
  cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
}).trim();
const commit = root => {
  git(root, ["add", "-A"]);
  git(root, ["-c", "core.hooksPath=/dev/null", "-c", "user.email=f@example.test", "-c", "user.name=fixture", "commit", "-qm", "fixture"]);
};
let hub;
let lines;

async function api(path, payload, expected = 200, method = payload === undefined ? "GET" : "POST") {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const headers = { "content-type": "application/json", ...signRequest(owner, { method, path, body }) };
  const response = await fetch(hub.base + path, { method, body, headers });
  const result = await response.json();
  assert.equal(response.status, expected, `${path}: ${JSON.stringify(result)}`);
  return result;
}
const readReview = () => api(`/review?project=${project}&seat=${seat}`);
const approve = (review, id) => api("/review/decision", { project, seat, tip: review.tip, id, decision: "approve" });

const integrate = (...args) => cli("integrate", ...args);

function cli(command, ...args) {
  // Keep the event loop responsive: a synchronous integrate can outlive the hub's keep-alive
  // timeout, leaving undici to reuse a socket whose close event is still queued behind spawnSync.
  const child = spawn(process.execPath, [join(ROOT, `bin/${command}.mjs`), ...args], {
    cwd: repo, timeout: 120000,
    env: {
      ...drillEnv(), AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus, RELAY_URL: hub.base, RELAY_PROJECT: project,
      RELAY_OWNER_IDENTITY: owner.name, TRANTOR_NO_KEYCHAIN: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "f@example.test", GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "f@example.test",
    },
  });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => {
      // eslint-disable-next-line no-control-regex
      const text = (stdout + stderr).replace(/\x1b\[[0-9;]*m/g, "");
      resolve({ code, text });
    });
  });
}

function setup() {
  mkdirSync(repo, { recursive: true });
  mkdirSync(join(bus, "keys"), { recursive: true });
  writeFileSync(join(bus, "keys", `${owner.name}.json`), JSON.stringify(owner));
  git(repo, ["init", "-q", "--initial-branch=integration"]);
  lines = Array.from({ length: 90 }, (_, i) => `original ${i}`);
  writeFileSync(join(repo, "three hunks.txt"), lines.join("\n") + "\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "intrev", private: true, scripts: { test: "true" } }));
  commit(repo);
  git(repo, ["worktree", "add", "-qb", `seat/${seat}`, seatDir]);
  for (const i of [10, 40, 70]) lines[i] = `changed ${i}`;
  writeFileSync(join(seatDir, "three hunks.txt"), lines.join("\n") + "\n");
  commit(seatDir);
}

try {
  setup();
  hub = await startTestHub({ dir: hubDir, env: {
    RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_STORE: "json", RELAY_STATE: join(hubDir, "bus.json"),
    RELAY_BOOTSTRAP_TOKEN: "", RELAY_DATABASE_URL: "", POSTGRES_URL: "", AGENT_BUS_DIR: hubDir, RELAY_REAP_INTERVAL_MS: "3600000",
  } });
  await api("/enroll", { name: owner.name, kind: owner.kind });
  await api(`/projects/${project}/git-policy`, { mode: "orchestrator", overrides: {}, revision: 0 }, 200, "PUT");

  await test("a seat with no review on the hub is not gated", async () => {
    const r = await integrate("--dry-run");
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /would merge seat\/reviewer/);
    assert.doesNotMatch(r.text, /skipped/);
  });

  await test("two of three approved: integrate skips the seat with its pending count and merges nothing", async () => {
    const before = git(repo, ["rev-parse", "HEAD"]);
    // Mixed mode puts the seat under review through the CLI the desktop runs.
    const published = await cli("review", "publish", "--json");
    assert.equal(published.code, 0, published.text);
    assert.deepEqual(JSON.parse(published.text).seats, [{ seat, tip: git(seatDir, ["rev-parse", "HEAD"]), hunks: 3, pending: 3 }]);
    let review = await readReview();
    for (const h of review.hunks.slice(0, 2)) review = await approve(review, h.id);
    assert.equal(review.pendingCount, 1);
    const dry = await integrate("--dry-run");
    assert.match(dry.text, /reviewer: skipped, 1 of 3 hunks pending/);
    const r = await integrate();
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /reviewer: skipped, 1 of 3 hunks pending/);
    assert.match(r.text, /nothing new to integrate/);
    assert.equal(git(repo, ["rev-parse", "HEAD"]), before);
  });

  await test("a commit that changes an approved hunk makes it pending again and integrate still skips", async () => {
    let review = await readReview();
    review = await approve(review, review.hunks[2].id);
    assert.equal(review.approvedTip, review.tip);
    lines[10] = "revised 10";
    writeFileSync(join(seatDir, "three hunks.txt"), lines.join("\n") + "\n");
    commit(seatDir);
    const r = await integrate();
    assert.match(r.text, /reviewer: skipped, 1 of 3 hunks pending/);
    review = await readReview();
    assert.equal(review.tip, git(seatDir, ["rev-parse", "HEAD"]));
    assert.equal(review.approvedTip, null);
    assert.equal(review.hunks.filter(h => h.decision === null).map(h => h.body.includes("+revised 10")).join(), "true");
  });

  await test("every hunk approved at the current tip: integrate merges the whole branch and writes a receipt", async () => {
    let review = await readReview();
    review = await approve(review, review.hunks.find(h => h.decision === null).id);
    assert.equal(review.pendingCount, 0);
    const tip = git(seatDir, ["rev-parse", "HEAD"]);
    const r = await integrate();
    assert.equal(r.code, 0, r.text);
    assert.match(r.text, /reviewer: all 3 hunks approved/);
    assert.match(r.text, /merged seat\/reviewer/);
    execFileSync("git", ["merge-base", "--is-ancestor", tip, "HEAD"], { cwd: repo });
    const receipts = join(bus, `harvest-${project}.json`);
    assert.ok(existsSync(receipts), "harvest receipt written");
    assert.ok(JSON.parse(readFileSync(receipts, "utf8")).receipts.some(x => tip.startsWith(x.seat)));
  });

  await test("an unreadable review or an older approved tip refuses the merge", async () => {
    const down = await checkSeatReview({ hub: "http://127.0.0.1:9", project, seat, dir: seatDir, base: "integration", fetchImpl: () => { throw new Error("connection refused"); } });
    assert.deepEqual([down.merge, down.reason], [false, "review unreadable (connection refused)"]);
    const forbidden = await checkSeatReview({ hub: hub.base, project, seat, dir: seatDir, base: "integration", fetchImpl: () => ({ status: 403, ok: false }) });
    assert.equal(forbidden.merge, false);
    const older = reviewVerdict({ hunks: [{}, {}], pendingCount: 0, approvedTip: null }, "b".repeat(40));
    assert.equal(older.merge, false);
    assert.match(older.reason, /older tip/);
    assert.equal(reviewVerdict(null).merge, true);
  });
} finally {
  await hub?.stop();
  rmSync(dir, { recursive: true, force: true });
}
