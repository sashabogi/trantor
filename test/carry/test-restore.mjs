// #17754: a restore reproduces the work exactly, or leaves the checkout alone and says why.
import { PROJECT, cloned, files, messy, ok, saved, started, untouched, refsOf } from "./_world.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, readlinkSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

for (const existing of [true, false]) {
  test(`every kind of change arrives in ${existing ? "an existing clone" : "a new checkout"}`, async () => {
    const w = started(), a = w.laptop, b = w.desk;
    messy(a);
    a.git("branch", "extra", a.git("commit-tree", "HEAD~1^{tree}", "-p", "HEAD~1", "-m", "extra"));
    if (existing) { cloned(w); b.put("ignored/mine.txt", "mine\n"); }
    await saved(a);
    const row = ok(await b.restore(), "restored");
    assert.ok(row.verified);
    assert.equal(files(b), files(a));
    assert.equal(b.git("rev-parse", "HEAD"), a.git("rev-parse", "HEAD"));
    assert.equal(b.git("symbolic-ref", "HEAD"), "refs/heads/feature/one");
    assert.equal(b.git("write-tree"), a.git("write-tree"));
    assert.equal(b.git("--git-dir", row.store, "rev-parse", row.created.find(ref => ref.from === "extra").branch), a.git("rev-parse", "extra"));
    for (const path of ["staged.txt", "src/app.js", "src/two.js", "a name with spaces.txt", "line\nbreak.txt", "caf\u00e9/\u65e5\u672c.txt"]) assert.equal(b.read(path), a.read(path), path);
    assert.equal(readlinkSync(b.at("link")), "/nowhere/secret-place");
    assert.ok(statSync(b.at("run.sh")).mode & 0o100); assert.ok(!(statSync(b.at("staged.txt")).mode & 0o100));
    assert.ok(!b.has("ignored/big.bin")); assert.equal(b.has("ignored/mine.txt"), existing);
    assert.equal(b.git("fsck", "--no-dangling"), "");
    if (!existing) { assert.equal(b.git("remote"), ""); assert.equal(row.origin, ""); }
    const again = await untouched(b, () => b.restore());
    ok(again, "already");
  });
}

test("restoring your own snapshot does nothing", async () => {
  const w = started(); messy(w.laptop);
  await saved(w.laptop);
  w.laptop.put("newer.txt", "newer\n");
  ok(await untouched(w.laptop, () => w.laptop.restore({ from: "laptop" })), "already");
  ok(await untouched(w.laptop, () => w.laptop.restore()), "already");
});

test("work goes over, moves on, and comes back without a decision", async () => {
  const w = started(), a = w.laptop, b = w.desk;
  messy(a); await saved(a);
  a.put("one-more.txt", "1\n"); await saved(a);
  ok(await b.restore(), "restored");
  b.git("add", "-A"); b.git("commit", "-qm", "finished on the desk"); b.put("next.txt", "next\n");
  await saved(b);
  const back = ok(await a.restore(), "restored");
  assert.match(back.from, /^desk\./);
  assert.equal(files(a), files(b)); assert.equal(a.git("rev-parse", "HEAD"), b.git("rev-parse", "HEAD")); assert.equal(a.read("next.txt"), "next\n");
  const store = join(a.bus, "carry", `${PROJECT}.git`);
  const [kept] = /refs\/trantor\/before\/\S+/.exec(refsOf(store, a.env));
  assert.equal(execFileSync("git", ["-C", store, "show", `${kept}:one-more.txt`], { env: a.env, encoding: "utf8" }), "1\n");
  a.put("third.txt", "3\n"); await saved(a);
  ok(await b.restore(), "restored"); assert.equal(b.read("third.txt"), "3\n");
});

test("a checkout with other work is left alone and the incoming work gets a private ref", async () => {
  const changes = {
    "its own uncommitted changes": m => m.put("src/app.js", "mine\n"),
    "different commits": m => { m.put("mine.txt", "mine\n"); m.git("add", "-A"); m.git("commit", "-qm", "mine"); },
    "git ignores it": m => m.put("fresh.log", "mine\n"),
    "never carried": m => { m.put(".env.local", "MINE=1\n"); m.git("add", ".env.local"); m.git("commit", "-qm", "env"); },
  };
  for (const [reason, change] of Object.entries(changes)) {
    const w = cloned(started()), a = w.laptop, b = w.desk;
    a.put("fresh.log", "theirs\n"); a.git("add", "-f", "fresh.log"); a.put("src/app.js", "theirs\n");
    await saved(a);
    change(b);
    const row = ok(await untouched(b, () => b.restore()), "decision");
    assert.match(row.decisions[0], new RegExp(reason)); assert.match(row.branch, /^refs\/trantor\/carry\/laptop\.[a-f0-9]+\/\d{8}-\d{6}-/);
    assert.equal(b.git("--git-dir", row.store, "show", `${row.branch}:src/app.js`), "theirs");
    const again = ok(await untouched(b, () => b.restore()), "decision");
    assert.equal(again.branch, row.branch);
    assert.equal(b.git("--git-dir", row.store, "for-each-ref", "refs/trantor/carry").split("\n").length, 1);
  }
});

test("branches that differ are kept apart and seat edits get a private ref", async () => {
  const w = started(), a = w.laptop, b = w.desk;
  a.git("push", "-q", "origin", "main:shared"); cloned(w);
  a.git("checkout", "-qb", "shared"); a.git("commit", "-q", "--allow-empty", "-m", "theirs"); a.git("checkout", "-q", "main");
  b.git("checkout", "-qb", "shared"); b.git("commit", "-q", "--allow-empty", "-m", "mine"); b.git("checkout", "-q", "main");
  const seat = join(a.home, "seat"); a.git("worktree", "add", "-q", "-b", "seat/one", seat); writeFileSync(join(seat, "seat.txt"), "seat\n");
  await saved(a);
  const mine = b.git("rev-parse", "shared"), row = ok(await b.restore(), "decision");
  assert.equal(b.git("rev-parse", "shared"), mine);
  assert.match(row.decisions[0], /branch shared is different/);
  assert.equal(b.git("--git-dir", row.store, "rev-parse", row.created.find(ref => ref.from === "seat/one").branch), a.git("rev-parse", "seat/one"));
  const edits = b.git("--git-dir", row.store, "for-each-ref", "--format=%(refname:short)", "refs/trantor/carry").split("\n").find(name => name.includes("edits"));
  assert.equal(b.git("--git-dir", row.store, "show", `${edits}:seat.txt`), "seat");
});

test("a busy target is skipped and a folder with files is refused", async () => {
  const w = cloned(started()), b = w.desk;
  w.laptop.put("x.txt", "x\n"); await saved(w.laptop);
  b.put(".git/index.lock", ""); ok(await b.restore(), "skipped"); assert.ok(b.has(".git/index.lock"));
  rmSync(b.dir, { recursive: true }); mkdirSync(b.dir); b.put("mine.txt", "mine\n");
  assert.match(ok(await b.restore(), "error").message, /already has files/); assert.equal(b.read("mine.txt"), "mine\n"); assert.ok(!b.has(".git"));
});
