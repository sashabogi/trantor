import { PROJECT, cloned, ok, refsOf, saved, started } from "./_world.mjs";
import { carryBackups } from "../../lib/carry.mjs";
import { interrupt } from "./_interrupt.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

test("1 folder swaps preserve ignored siblings", async () => {
  for (const staged of [true, false]) {
    const w = cloned(started()), a = w.laptop, b = w.desk;
    b.put("src/mine.log", "mine");
    rmSync(a.at("src"), { recursive: true });
    a.put("src", "file"); a.put("README.txt", "new");
    if (staged) a.git("add", "-A");
    await saved(a);
    const result = await b.restore();
    assert.equal(b.read("src/mine.log"), "mine");
    assert.equal(b.read("src/app.js"), "let a = 1;\n");
    assert.equal(b.read("README.txt"), "hello\n");
    ok(result, "fresh");
  }
});

test("2 submodule swaps preserve local work", async () => {
  const w = started(), a = w.laptop, b = w.desk;
  a.git("submodule", "--quiet", "add", w.origin, "module");
  a.git("commit", "-qm", "module"); a.git("push", "-q"); cloned(w);
  b.git("submodule", "update", "--init", "-q"); b.put("module/local", "mine");
  a.git("rm", "-qf", "module"); a.put("module", "incoming"); a.git("add", "-A");
  await saved(a);
  const result = await b.restore();
  assert.equal(b.read("module/local"), "mine");
  ok(result, "fresh");
});

test("3 concurrent editor bytes survive replacement", async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put("README.txt", "new"); a.git("add", "-A"); await saved(a);
  const result = await interrupt(b, "editor");
  assert.equal(b.read("README.txt"), "editor");
  assert.match(result.message, /not uptodate|changed|left as it is/i);
});

test("4 killed restore keeps originals and labels its later backup", async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put("README.txt", "new"); a.git("add", "-A"); await saved(a);
  await interrupt(b);
  const result = ok(await b.restore(), "fresh");
  assert.match(result.message, /recover/);
  assert.equal(b.read("README.txt"), "new");
  assert.equal((await carryBackups({project: PROJECT, env: b.env})).backups.length, 2);
  assert.ok(!b.has(".git/index.lock"));
});

test("5 two moves keep every before ref without borrowed objects", async () => {
  const { laptop: a } = started();
  const dir = join(a.bus, "carry");
  let current = a.dir;
  for (let i = 0; i < 3; i++) {
    ok(await a.save({ dir: current, force: true }), "saved");
    if (i === 2) break;
    writeFileSync(join(dir, PROJECT + ".git", "marker"), String(i));
    renameSync(current, current + "-moved"); current += "-moved";
  }
  assert.equal((await carryBackups({project: PROJECT, env: a.env})).backups.length, 3);
});

test("6 odd worktree branch cannot poison metadata", async () => {
  const { laptop: a, desk: b, vault } = started();
  const seat = join(a.home, "side");
  a.git("worktree", "add", "-qb", "fix/-x", seat); writeFileSync(join(seat, "wip"), "side");
  a.put("main-work", "mine");
  await saved(a); ok(await b.restore(), "restored");
  assert.equal(b.read("main-work"), "mine");
  const work = a.git("--git-dir", vault, "for-each-ref", "--format=%(refname)", "refs/trantor").split("\n").find(ref => ref.endsWith("/work"));
  a.git("--git-dir", vault, "update-ref", "-d", work);
  assert.equal((await a.status()).restorable, false);
});

test("7 duplicate labels and foreign overwrites", async () => {
  const { laptop: a, desk: b, vault } = cloned(started());
  b.config({ machineLabel: "laptop" });
  a.put("a", "one"); b.put("b", "two");
  await saved(a); await saved(b);
  const refs = refsOf(vault, a.env).split("\n").filter(line => line.includes("/manifest "));
  assert.equal(refs.length, 2);
  const [ref, sha] = refs[0].split(" ");
  a.git("--git-dir", vault, "update-ref", ref, refs[1].split(" ")[1], sha);
  const rows = [await a.save(), await b.save()];
  assert.ok(rows.some(row => row.status === "error" && /changed|different/.test(row.message)));
});
