// #17754: saving must be complete, private and invisible.
import { FAKE_SECRET, PROJECT, allContent, cloned, indexStamp, messy, plainStatus, refsOf, started, visible, world } from "./_world.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { carryMachine, carryBackups } from "../../lib/carry.mjs";
import { lockProject, readState, installationId } from "../../lib/carry/store.mjs";
import { gitProcess } from "../../lib/carry/process.mjs";

const saved = async (m, options) => { const row = await m.save(options); assert.equal(row.status, "saved", row.message); return row; };
const inVault = (w, ref) => w.laptop.git("--git-dir", w.vault, "ls-tree", "-r", "-z", "--name-only", ref).split("\0").filter(Boolean);
const workRef = m => `refs/trantor/carry/${carryMachine(m.env)}/work`;

test("a save leaves files, index, refs, reflog, stash and hooks byte for byte the same", async () => {
  const w = started(), m = w.laptop;
  m.put("src/app.js", "stashed\n"); m.git("stash");
  messy(m);
  m.put(".git/hooks/pre-push", "#!/bin/sh\ntouch \"$PWD/hook-ran\"\nexit 1\n", 0o755);
  m.put(".git/hooks/post-index-change", "#!/bin/sh\ntouch \"$PWD/hook-ran\"\n", 0o755);
  m.put(".git/hooks/reference-transaction", "#!/bin/sh\ntouch \"$PWD/hook-ran\"\n", 0o755);
  m.git("config", "core.logAllRefUpdates", "always");
  const status = plainStatus(m), stash = m.git("stash", "list"), log = m.git("reflog"), stamp = indexStamp(m);
  const before = visible(m);
  await saved(m);
  assert.deepEqual(visible(m), before);
  assert.equal(indexStamp(m), stamp);
  assert.equal(plainStatus(m), status);
  assert.equal(m.git("stash", "list"), stash);
  assert.equal(m.git("reflog"), log);
  assert.ok(!m.has("hook-ran"));
});

test("the user committing, staging and editing during saves never breaks either side", async () => {
  const w = started(), m = w.laptop;
  await saved(m);
  const script = `i=0; while [ $i -lt 40 ]; do i=$((i+1)); echo $i > busy.txt; git add busy.txt && git commit -qm "c$i" || exit 9; echo $i.5 >> busy.txt; done`;
  const user = spawn("sh", ["-c", script], { cwd: m.dir, env: m.env, stdio: "ignore" });
  const ended = new Promise(done => user.on("exit", done));
  let code = null;
  ended.then(value => { code = value; });
  while (code === null) {
    const row = await m.save();
    assert.ok(["saved", "unchanged", "skipped"].includes(row.status), row.message);
    await new Promise(done => setTimeout(done, 5));
  }
  assert.equal(code, 0, "every user commit went through");
  assert.equal(m.git("rev-list", "--count", "HEAD"), "41");
  assert.match(m.git("fsck", "--no-dangling"), /^$/);
  await saved(m, { force: true });
  assert.equal(m.git("--git-dir", w.vault, "show", `${workRef(m)}:busy.txt`), "40\n40.5");
});

test("origin receives nothing, whatever the push settings say", async () => {
  const w = started(), m = w.laptop;
  messy(m);
  m.git("config", "remote.origin.pushurl", w.origin);
  m.git("config", "remote.origin.mirror", "true");
  m.git("config", "push.default", "matching");
  m.git("config", "remote.pushDefault", "origin");
  for (const scope of ["--local", "--global"]) {
    m.git("config", scope, `url.${w.origin}.insteadOf`, w.vault);
    m.git("config", scope, `url.${w.origin}.pushInsteadOf`, w.vault);
  }
  const before = refsOf(w.origin, m.env), objects = allContent(w.origin, m.env);
  await saved(m);
  assert.equal(refsOf(w.origin, m.env), before);
  assert.equal(allContent(w.origin, m.env), objects);
  assert.ok(refsOf(w.vault, m.env).split("\n").filter(Boolean).every(line => line.startsWith("refs/trantor/carry/laptop.")));
});

test("ignored files, environment files, keys, secrets and large files stay here and are listed", async () => {
  const w = started(), m = w.laptop;
  m.config({ carryMaxFileMb: 1 });
  m.put(".env.local", "PLACE=env-marker\n");
  m.put("config/.env", "PLACE=env-marker\n"); m.git("add", "config/.env");
  m.put("deploy.pem", "pem-marker\n");
  m.put("notes.txt", `token ${FAKE_SECRET}\n`);
  m.put("src/app.js", `let a = "${FAKE_SECRET}";\n`); m.git("add", "src/app.js");
  m.put("large.bin", Buffer.alloc(1048577, 65));
  m.put("ignored/x.txt", "ignored-marker\n");
  m.put("fine.txt", "fine\n");
  symlinkSync(m.at(".env.local"), m.at("pointer"));
  const row = await saved(m);
  assert.deepEqual(row.skipped.map(entry => entry.path).sort(), [".env.local", "config/.env", "deploy.pem", "large.bin", "notes.txt", "src/app.js"]);
  assert.match(row.skipped.find(entry => entry.path === "large.bin").reason, /2 MB and the limit is 1 MB/);
  const content = allContent(w.vault, m.env);
  for (const word of ["env-marker", "pem-marker", "ignored-marker", FAKE_SECRET]) assert.ok(!content.includes(word), word);
  assert.ok(!allContent(join(m.bus, "carry", `${PROJECT}.git`), { ...m.env }).includes(`token ${FAKE_SECRET}`));
  assert.ok(inVault(w, workRef(m)).includes("fine.txt"));
  assert.equal(m.git("--git-dir", w.vault, "show", `${workRef(m)}:src/app.js`), "let a = 1;");
  assert.equal(m.git("--git-dir", w.vault, "show", `${workRef(m)}:pointer`), m.at(".env.local"));
});

test("a commit with a secret stays here, and its other files travel as staged edits", async () => {
  const w = started(), m = w.laptop;
  m.put("good.txt", "good\n"); m.git("add", "-A"); m.git("commit", "-qm", "clean one");
  const clean = m.git("rev-parse", "HEAD");
  m.put(".env.production", "PLACE=env-marker\n"); m.put("also.txt", "also\n");
  m.git("add", "-A"); m.git("commit", "-qm", "oops");
  m.git("branch", "other");
  m.git("commit", "-q", "--allow-empty", "-m", "later");
  for (const round of [1, 2]) {
    const row = await saved(m, { force: true });
    assert.equal(row.manifest.head, clean, `round ${round}`);
    assert.deepEqual(row.held.map(entry => [entry.branch, entry.commits, entry.path]), [["a held branch", 2, ".env.production"], ["a held branch", 2, ".env.production"], ["a held branch", 1, ".env.production"]]);
    assert.ok(!allContent(w.vault, m.env).includes("env-marker"));
    assert.ok(inVault(w, workRef(m)).includes("also.txt"));
  }
});

test("unpushed and seat branches travel on every save, pushed ones do not", async () => {
  const w = started(), m = w.laptop;
  m.git("branch", "pushed"); m.git("push", "-q", "origin", "pushed");
  m.git("checkout", "-qb", "local-only"); m.put("l.txt", "l\n"); m.git("add", "-A"); m.git("commit", "-qm", "local"); m.git("checkout", "-q", "main");
  const seat = join(m.home, "seat-one");
  m.git("worktree", "add", "-q", "-b", "seat/one", seat);
  writeFileSync(join(seat, "seat-edit.txt"), "seat\n");
  for (const text of ["a", "b"]) {
    m.put("again.txt", text);
    const row = await saved(m);
    assert.deepEqual(row.manifest.branches.map(entry => [entry.name, entry.ahead, entry.seat]), [["local-only", 1, false], ["main", 0, false], ["seat/one", 0, true]]);
    assert.deepEqual(row.manifest.worktrees.map(entry => entry.branch), ["seat/one"]);
    assert.deepEqual(row.skipped, []);
  }
});

test("nothing changed means no push, and a stale time stamp does not hide an edit", async () => {
  const w = started(), m = w.laptop;
  m.put("wip.txt", "1111\n");
  await saved(m);
  const refs = refsOf(w.vault, m.env);
  rmSync(w.vault, { recursive: true });
  assert.equal((await m.save()).status, "saved");
  assert.ok(existsSync(w.vault), "missing vault was repaired");
  m.put("wip.txt", "2222\n");
  await saved(m);
  assert.notEqual(refsOf(w.vault, m.env), refs);
  assert.equal(m.git("--git-dir", w.vault, "show", `${workRef(m)}:wip.txt`), "2222");
  // Same size, same mtime as the index: git calls this racily clean and must look inside.
  m.put("src/app.js", "let a = 7;\n");
  const when = Number(indexStamp(m) / 1000000n) / 1000;
  utimesSync(m.at("src/app.js"), when, when);
  await saved(m);
  assert.equal(m.git("--git-dir", w.vault, "show", `${workRef(m)}:src/app.js`), "let a = 7;");
});

test("a busy checkout is skipped with a reason", async () => {
  const w = started(), m = w.laptop;
  m.put(".git/index.lock", "");
  assert.match((await m.save()).message, /another git command is running/);
  rmSync(m.at(".git/index.lock"));
  m.git("checkout", "-qb", "side"); m.put("src/app.js", "side\n"); m.git("commit", "-qam", "side");
  m.git("checkout", "-q", "main"); m.put("src/app.js", "main\n"); m.git("commit", "-qam", "main");
  assert.throws(() => m.git("merge", "side"));
  const merge = await m.save();
  assert.equal(merge.status, "skipped"); assert.match(merge.message, /a merge is in progress/);
  m.git("merge", "--abort");
  assert.throws(() => m.git("rebase", "side"));
  assert.match((await m.save()).message, /a rebase is in progress/);
  m.git("rebase", "--abort");
  m.put("src/app.js", "stash me\n"); m.git("stash"); m.put("src/app.js", "other\n"); m.git("commit", "-qam", "other");
  assert.throws(() => m.git("stash", "pop"));
  assert.match((await m.save()).message, /unresolved conflicts/);
  m.git("reset", "-q", "--hard");
  const release = lockProject(m.env, PROJECT);
  assert.match((await m.save()).message, /another carry run/);
  release();
  writeFileSync(join(m.bus, "carry", `${PROJECT}.lock`), JSON.stringify({machine: installationId(m.env), pid: 999999999, start: "old"}));
  await saved(m);
});

test("time is bounded and a late run is skipped, not failed", async () => {
  const w = started();
  const row = await w.laptop.save({ timeoutMs: 1 });
  assert.equal(row.status, "skipped"); assert.match(row.message, /ran out of time/);
  await saved(w.laptop);
});

test("empty repos, detached commits, submodules and shallow clones are saved", async () => {
  const empty = world(), e = empty.laptop;
  mkdirSync(e.dir); e.git("init", "-q"); e.put("first.txt", "first\n");
  assert.equal((await saved(e)).manifest.head, null);

  const w = started(), m = w.laptop;
  m.git("checkout", "-q", "--detach"); m.git("commit", "-q", "--allow-empty", "-m", "loose");
  const loose = await saved(m);
  assert.equal(loose.manifest.branch, null); assert.equal(loose.manifest.ahead, 1);
  m.git("checkout", "-q", "main");
  m.git("submodule", "--quiet", "add", w.origin, "lib/sub");
  m.put("lib/sub/inside.txt", "inside-marker\n");
  mkdirSync(m.at("nested")); m.git("init", "-q", "nested"); m.put("nested/n.txt", "nested-marker\n");
  const sub = await saved(m);
  assert.deepEqual(sub.manifest.submodules.map(entry => entry.path), ["lib/sub"]);
  assert.deepEqual(sub.skipped, [{ path: "nested/", reason: "it is a separate git repository" }]);
  assert.ok(!/inside-marker|nested-marker/.test(allContent(w.vault, m.env)));
});

test("a file swapped for a link or folder, a mode change and hidden index flags are all seen", async () => {
  const w = started(), m = w.laptop;
  for (const name of ["one", "two", "three"]) m.put(`${name}.txt`, name);
  m.git("add", "-A"); m.git("commit", "-qm", "files");
  rmSync(m.at("one.txt")); symlinkSync("two.txt", m.at("one.txt"));
  rmSync(m.at("README.txt")); m.put("README.txt/inner.txt", "inner\n");
  chmodSync(m.at("two.txt"), 0o755);
  m.git("update-index", "--assume-unchanged", "three.txt"); m.put("three.txt", "hidden edit");
  await saved(m);
  const tree = m.git("--git-dir", w.vault, "ls-tree", "-r", workRef(m));
  assert.match(tree, /120000 blob \S+\tone\.txt/); assert.match(tree, /100755 blob \S+\ttwo\.txt/); assert.match(tree, /README\.txt\/inner\.txt/);
  assert.equal(m.git("--git-dir", w.vault, "show", `${workRef(m)}:three.txt`), "three");
  assert.match(m.git("ls-files", "-v", "three.txt"), /^h /);
  const refs = (await carryBackups({project: PROJECT, env: m.env})).backups;
  assert.equal(m.git("--git-dir", refs[0].dir, "show", `refs/trantor/before/${refs[0].id}:three.txt`), "hidden edit");
});

test("the manifest names the hand-off, session, cards and base, and no login", async () => {
  const w = started(), m = w.laptop;
  mkdirSync(join(m.bus, "handoffs"));
  for (const n of [9, 10]) writeFileSync(join(m.bus, "handoffs", `${PROJECT}-${n}.json`), "{}");
  writeFileSync(join(m.bus, "handoffs", `${PROJECT}-other-99.json`), "{}");
  writeFileSync(join(m.bus, "orch-sessions.txt"), `${PROJECT}\tsession-1\tclaude\t\n`);
  m.git("remote", "set-url", "origin", "https://someone:hunter@example.test/x.git");
  const { manifest, notes } = await saved(m, { cards: [7, 3, 7] });
  assert.deepEqual([manifest.schema, manifest.project, manifest.machine, manifest.handoff, manifest.session, manifest.cards], [1, PROJECT, carryMachine(m.env), `${PROJECT}-10`, "session-1", [3, 7]]);
  assert.equal(manifest.base, m.git("rev-parse", "origin/main"));
  assert.equal(manifest.origin, "");
  assert.ok(notes.some(note => /origin.*left out/i.test(note)));
  assert.equal(readState(m.env, PROJECT).savedAt, manifest.time);
});

test("status says when, where and whether it can be restored", async () => {
  const w = started(), m = w.laptop;
  assert.equal((await m.status()).restorable, false);
  await saved(m);
  const row = await m.status();
  assert.ok(row.restorable); assert.equal(row.remote, w.vault); assert.ok(row.savedAt);
  const other = await cloned(w).desk.status();
  assert.deepEqual(other.others.map(entry => [entry.machine, entry.branch, entry.restorable]), [[carryMachine(m.env), "main", true]]);
  rmSync(w.vault, { recursive: true });
  assert.equal((await m.status()).restorable, false);
});

test("saving a project that did not change stays cheap", async () => {
  const w = started();
  await saved(w.laptop);
  // Git calls, not seconds: a busy machine is slower, but it never makes carry do more.
  const run = gitProcess.spawnSync;
  let calls = 0;
  gitProcess.spawnSync = (...args) => { calls++; return run(...args); };
  try { for (let i = 0; i < 10; i++) assert.equal((await w.laptop.save()).status, "unchanged"); } finally { gitProcess.spawnSync = run; }
  assert.ok(calls > 0 && calls <= 650, `${calls} Git calls for ten unchanged saves`);
  assert.ok(readFileSync(join(w.laptop.bus, "carry", `${PROJECT}.json`), "utf8").length < 100000);
});
