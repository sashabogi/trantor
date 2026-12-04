import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createCrewAdapter } from "../../lib/dispatcher/harness/crew.mjs";
import { createPublicationBroker } from "../../lib/dispatcher/harness/publication.mjs";
import { createFakeBoundary, createFakeProvider, createFakeSupervisor } from "./fake-supervisor.mjs";
import { fixtureLaunch } from "./adapter-kit.mjs";

const output = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(output, { recursive: true });
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");

function git(worktree, args) {
  const result = spawnSync("git", args, { cwd: worktree, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function repository(t) {
  const root = mkdtempSync(join(output, "stop-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, ".gitignore"), ".agent-bus-out/\n");
  writeFileSync(join(root, "sentinel.txt"), "do-not-change\n");
  writeFileSync(join(root, "src", "allowed.txt"), "initial\n");
  git(root, ["init", "-q"]);
  git(root, ["config", "user.email", "dispatcher@example.invalid"]);
  git(root, ["config", "user.name", "Dispatcher Drill"]);
  git(root, ["add", ".gitignore", "sentinel.txt", "src/allowed.txt"]);
  git(root, ["commit", "-qm", "base"]);
  return { root, baseSha: git(root, ["rev-parse", "HEAD"]) };
}

test("mid-swap stop crash preserves harvest and dirty recovery without releasing holds", async t => {
  const { root, baseSha } = repository(t);
  writeFileSync(join(root, "src", "allowed.txt"), "committed work plus dirty delta\n");
  writeFileSync(join(root, "src", "new.txt"), "untracked allowed work\n");
  git(root, ["add", "src/allowed.txt"]);
  git(root, ["commit", "-qm", "attempt work"]);
  writeFileSync(join(root, "src", "allowed.txt"), "dirty after commit\n");
  const faults = { stopCrash: true };
  const supervisor = createFakeSupervisor(faults);
  const publication = createPublicationBroker();
  const adapter = createCrewAdapter({ supervisor, provider: createFakeProvider(), publication,
    boundary: createFakeBoundary(), journalFile: join(root, ".agent-bus-out", "journal.json") });
  const launch = fixtureLaunch({ baseSha, worktree: root,
    manifest: [{ kind: "tree", key: "src", mode: "write" }] });
  await adapter.launch(launch);
  await assert.rejects(adapter.cancel({ launchToken: launch.launchToken, generation: 1 }), /stop crash/);
  assert.equal((await adapter.observe({ launchToken: launch.launchToken })).state, "unknown");
  faults.stopCrash = false;
  supervisor.resolveOrphan(launch.launchToken);
  const stopped = await adapter.cancel({ launchToken: launch.launchToken, generation: 1 });
  assert.equal(stopped.state, "cancelled");
  const handoff = await adapter.handoff({ launchToken: launch.launchToken, generation: 1,
    target: { verify: async ({ recovery }) => recovery.harvestRef === "refs/heads/harvest/42"
      && recovery.artifact.contentHash.startsWith("sha256:") } });
  assert.equal(handoff.readyForReplacement, true);
  assert.equal(handoff.claimsReleased, false);
  assert.equal(handoff.liabilitiesReleased, false);
  assert.equal(git(root, ["rev-parse", "refs/heads/harvest/42"]), git(root, ["rev-parse", "HEAD"]));
  assert.equal(existsSync(handoff.recovery.artifact.path), true);
  const recovery = JSON.parse(readFileSync(handoff.recovery.artifact.path, "utf8"));
  assert.equal(recovery.baseSha, baseSha);
  assert.ok(recovery.files.some(file => file.path === "src/allowed.txt"));
  assert.ok(recovery.files.some(file => file.path === "src/new.txt"));
  const resumedLaunch = fixtureLaunch({ ...launch, launchToken: "resumed-after-stop", generation: 2,
    resume: { previousGeneration: 1, previousLaunchToken: launch.launchToken,
      checkpointRef: handoff.recovery.artifact.contentHash, cumulative: { spentMicros: 0, calls: 0 } } });
  const resumed = await adapter.launch(resumedLaunch);
  assert.equal(resumed.state, "running");
  assert.equal(resumed.checkpointRef, handoff.recovery.artifact.contentHash);
  assert.equal(supervisor.launches(), 2);
  assert.equal((await adapter.launch(resumedLaunch)).state, "running");
  assert.equal(supervisor.launches(), 2);
});

test("out-of-manifest and stale-generation publication leave sentinel hashes unchanged", async t => {
  const { root, baseSha } = repository(t);
  const broker = createPublicationBroker();
  const before = hash(join(root, "sentinel.txt"));
  writeFileSync(join(root, "sentinel.txt"), "escaped\n");
  assert.throws(() => broker.assertPublishable({ worktree: root, baseSha,
    manifest: [{ kind: "file", key: "src/allowed.txt", mode: "write" }],
    generation: 1, expectedGeneration: 1 }), error => error.code === "permission_denied");
  assert.notEqual(hash(join(root, "sentinel.txt")), before);
  writeFileSync(join(root, "sentinel.txt"), "do-not-change\n");
  assert.throws(() => broker.assertPublishable({ worktree: root, baseSha,
    manifest: [{ kind: "tree", key: "src", mode: "write" }],
    generation: 1, expectedGeneration: 2 }), error => error.code === "attempt_conflict");
  assert.equal(hash(join(root, "sentinel.txt")), before);
  assert.throws(() => broker.preserve(fixtureLaunch({ baseSha, worktree: root }),
    { stopped: false, containmentEmpty: false }), /proof|containment/i);
});
