import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parkSeatWork } from "../../lib/seat-park.mjs";
import { closeRetiredPane, retireIdleSeat } from "../../lib/seat-retirement.mjs";
import { trimSeatOutputs } from "../../lib/disk.mjs";

function fixture(t) {
  const out = resolve(".agent-bus-out");
  mkdirSync(out, { recursive: true });
  const home = mkdtempSync(join(out, "retire-seat-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bus = join(home, ".agent-bus"), project = "demo", persona = "worker";
  const worktree = join(bus, "worktrees", project, persona);
  mkdirSync(worktree, { recursive: true });
  const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args) => execFileSync("git", ["-C", worktree, ...args], { encoding: "utf8", env }).trim();
  const run = (file, args, options) => spawnSync(file, args, { ...options, env });
  git("init", "-q", "-b", "seat/worker");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(worktree, ".gitignore"), ".agent-bus-out/\nnode_modules\ntarget/\n");
  writeFileSync(join(worktree, "tracked"), "original");
  git("add", "--", ".gitignore", "tracked");
  git("commit", "-qm", "fixture");
  writeFileSync(join(worktree, "tracked"), "staged");
  git("add", "--", "tracked");
  writeFileSync(join(worktree, "tracked"), "unstaged");
  writeFileSync(join(worktree, "new"), "untracked");
  mkdirSync(join(worktree, ".agent-bus-out", "DerivedData"), { recursive: true });
  mkdirSync(join(worktree, "target"));
  mkdirSync(join(worktree, ".agent-bus-out", "notes"));
  mkdirSync(join(worktree, ".agent-bus-out", "notes", "test-target"));
  writeFileSync(join(worktree, ".agent-bus-out", "notes", "test-target", "proof.txt"), "keep this result");
  writeFileSync(join(worktree, ".agent-bus-out", "notes", "report"), "keep");
  mkdirSync(join(home, "shared"));
  symlinkSync(join(home, "shared"), join(worktree, "node_modules"));
  writeFileSync(join(bus, "crew-windows.txt"), "demo\therdr\tworker\tw2:p4\ndemo\therdrws\tworkspace\tw2\n");
  const calls = [];
  const params = {
    bus, project, persona, worktree, session: "worker:demo", reason: "idle", attemptId: 123, now: Date.now(),
    cards: ["testing", "blocked", "doing"].map((status, id) => ({ id: id + 1, status, assignee: "worker:demo" })),
    park: args => parkSeatWork({ ...args, home, run }),
    stopContainers: async () => calls.push(["containers"]),
    clean: args => trimSeatOutputs({ ...args, home, referenceText: new Map([[project, ""]]), cwds: () => [], log: () => {},
      exec: (file, argv) => file === "git" ? run(file, argv, { encoding: "utf8" }) : { status: 0, stdout: "" } }),
    post: async (path, payload) => { calls.push([path, payload]); return { ok: true }; },
  };
  return { calls, git, params, worktree };
}

test("retirement preserves the index, tracked edits and new files on a park branch, trims private builds and reports resume", async t => {
  const { calls, git, params, worktree } = fixture(t);
  const record = await retireIdleSeat(params);
  const branch = record.snapshot.branch;
  assert.match(branch, /^park\/demo\/worker-/);
  assert.equal(git("branch", "--show-current"), "seat/worker");
  assert.equal(git("status", "--porcelain"), "");
  assert.equal(git("show", branch + ":tracked"), "unstaged");
  assert.equal(git("show", branch + "^2:tracked"), "staged");
  assert.equal(git("show", branch + "^3:new"), "untracked");
  assert.ok(!existsSync(join(worktree, "target")) && !existsSync(join(worktree, ".agent-bus-out", "DerivedData")));
  assert.ok(existsSync(join(worktree, "node_modules")));
  assert.ok(existsSync(join(worktree, ".agent-bus-out", "notes", "report")));
  assert.ok(existsSync(join(worktree, ".agent-bus-out", "notes", "test-target")), "personal results keep their build-named container");
  const notes = calls.filter(([path]) => path === "/task/update");
  assert.equal(notes.length, 3);
  assert.ok(notes.every(([, payload]) => !payload.status && payload.note.includes("resume with trantor up worker") && payload.note.includes(branch)));
  assert.equal(calls.at(-1)[0], "/unregister");
  const panes = [];
  const fake = (tool, args) => { panes.push([tool, args]); return { status: 0 }; };
  assert.equal(closeRetiredPane(record.rows, { HERDR_PANE_ID: "w2:p3" }, fake), false);
  assert.equal(closeRetiredPane(record.rows, { HERDR_PANE_ID: "w2:p4" }, fake), true);
  assert.deepEqual(panes, [["herdr", ["pane", "close", "w2:p4"]]]);
  git("stash", "apply", "--index", branch);
  assert.equal(readFileSync(join(worktree, "new"), "utf8"), "untracked");
  assert.equal(readFileSync(join(worktree, "tracked"), "utf8"), "unstaged");
  assert.equal(git("show", ":tracked"), "staged");
});

test("a failed park keeps the runner registered and leaves outputs untouched", async t => {
  const { params, calls, worktree } = fixture(t);
  await assert.rejects(retireIdleSeat({ ...params, park() { throw new Error("save failed"); } }), /save failed/);
  assert.deepEqual(calls, []);
  assert.ok(existsSync(join(worktree, "target")) && existsSync(join(worktree, "new")));
});

test("a dirty shared checkout is never stashed or retired", async t => {
  const { params, calls, worktree, git } = fixture(t);
  const before = git("status", "--porcelain");
  await assert.rejects(retireIdleSeat({ ...params, worktree: "", sharedWorktree: worktree }), /clean worktree/);
  assert.equal(git("status", "--porcelain"), before);
  assert.deepEqual(calls, []);
});

test("new edits after parking keep the seat registered and the original park recoverable", async t => {
  const { params, calls, worktree, git } = fixture(t);
  const late = join(worktree, "late");
  await assert.rejects(retireIdleSeat({ ...params, clean: async () => {
    writeFileSync(late, "new work");
    return [];
  } }), /clean worktree/);
  assert.equal(calls.some(([path]) => path === "/unregister"), false);
  assert.equal(readFileSync(late, "utf8"), "new work");
  const record = JSON.parse(readFileSync(join(params.bus, "retired-worker-demo.json"), "utf8"));
  assert.equal(git("show", record.snapshot.branch + "^3:new"), "untracked");
});

test("a new wake prevents unregister and card updates", async t => {
  const { params, calls } = fixture(t);
  await assert.rejects(retireIdleSeat({ ...params, quiet: async () => false }), /new work/);
  assert.deepEqual(calls, [["containers"]]);
});

test("a retry after a failed ref write pins the original stash before cleanup", async t => {
  const { params, calls, git, worktree } = fixture(t);
  const fail = args => parkSeatWork({ ...args, home: resolve(params.bus, ".."),
    run: (command, argv, options) => argv.includes("update-ref")
      ? { status: 1, stderr: "fixture write failure" }
      : spawnSync(command, argv, { ...options, env: { HOME: resolve(params.bus, ".."), PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" } }),
  });
  await assert.rejects(retireIdleSeat({ ...params, park: fail }), /fixture write failure/);
  assert.deepEqual(calls, []);
  assert.ok(existsSync(join(worktree, "target")));
  const record = await retireIdleSeat(params);
  assert.equal(git("show", record.snapshot.branch + "^3:new"), "untracked");
  assert.ok(!existsSync(join(worktree, "target")));
});
