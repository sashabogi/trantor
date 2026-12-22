// #17754: unusual repositories, and snapshots that try to write where they should not.
import { cloned, files, ok, saved, started, untouched, world } from "./_world.mjs";
import { carryMachine } from "../../lib/carry.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

test("empty repos, detached commits, shallow clones and submodules come back", async () => {
  const empty = world(), e = empty.laptop;
  mkdirSync(e.dir); e.git("init", "-q", "-b", "trunk"); e.put("first.txt", "first\n"); e.git("add", "-A"); e.put("second.txt", "2\n");
  await saved(e); ok(await empty.desk.restore(), "restored");
  assert.equal(files(empty.desk), files(e)); assert.equal(empty.desk.git("symbolic-ref", "HEAD"), "refs/heads/trunk");

  const d = started(); d.laptop.git("checkout", "-q", "--detach"); d.laptop.git("commit", "-q", "--allow-empty", "-m", "loose"); await saved(d.laptop);
  ok(await d.desk.restore(), "restored"); assert.equal(d.desk.git("rev-parse", "HEAD"), d.laptop.git("rev-parse", "HEAD")); assert.throws(() => d.desk.git("symbolic-ref", "-q", "HEAD"));

  const s = started();
  for (const n of [1, 2]) s.laptop.git("commit", "-q", "--allow-empty", "-m", `more ${n}`);
  s.laptop.git("push", "-q"); rmSync(s.laptop.dir, { recursive: true });
  execFileSync("git", ["clone", "-q", "--depth=1", `file://${s.origin}`, s.laptop.dir], { env: s.laptop.env });
  s.laptop.put("w.txt", "w\n"); s.laptop.git("add", "-A"); s.laptop.git("commit", "-qm", "on shallow"); s.laptop.put("w.txt", "w2\n");
  await saved(s.laptop);
  const third = s.machine("third"); cloned(s, third);
  ok(await third.restore(), "restored"); assert.equal(third.read("w.txt"), "w2\n");
  assert.equal(third.git("rev-parse", "--is-shallow-repository"), "false"); assert.equal(third.git("rev-list", "--count", "HEAD"), "4");
  ok(await s.desk.restore(), "restored"); assert.equal(s.desk.git("rev-parse", "--is-shallow-repository"), "true"); assert.equal(s.desk.git("fsck", "--no-dangling"), "");

  const m = started(); m.laptop.git("submodule", "--quiet", "add", m.origin, "lib/sub"); await saved(m.laptop);
  const row = ok(await m.desk.restore(), "restored"); assert.match(row.notes.join(), /1 submodule recorded/); assert.equal(m.desk.git("ls-files", "-s", "lib/sub"), m.laptop.git("ls-files", "-s", "lib/sub"));
});

test("Git LFS pointers travel as pointers and no filter runs", async () => {
  const w = started(), a = w.laptop, b = w.desk;
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"0".repeat(64)}\nsize 12\n`;
  a.put(".gitattributes", "*.psd filter=lfs diff=lfs merge=lfs -text\n"); a.put("art.psd", pointer); a.git("add", "-A"); a.git("commit", "-qm", "art");
  b.env.GIT_CONFIG_GLOBAL = join(b.home, ".gitconfig");
  execFileSync("git", ["config", "--global", "filter.lfs.smudge", `touch ${join(w.root, "smudged")}; cat`], { env: b.env });
  await saved(a);
  const row = ok(await b.restore(), "restored");
  assert.equal(b.read("art.psd"), pointer); assert.match(row.notes.join(), /git lfs pull/); assert.ok(!existsSync(join(w.root, "smudged")));
});

test("names that differ only in case are never merged on a disk that ignores case", async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  const blob = a.git("hash-object", "-w", "README.txt");
  a.git("update-index", "--add", "--cacheinfo", `100644,${blob},Twin.txt`); a.git("update-index", "--add", "--cacheinfo", `100644,${blob},twin.txt`);
  a.git("commit", "-qm", "twins"); a.put("Twin.txt", "hello\n"); if (!existsSync(a.at("twin.txt"))) a.put("twin.txt", "hello\n");
  await saved(a);
  b.git("config", "core.ignoreCase", "true");
  const row = ok(await untouched(b, () => b.restore()), "decision");
  assert.match(row.decisions[0], /same name on this disk/);
});

test("a hostile snapshot cannot write outside the checkout, into git's folder or through a link", async () => {
  const forge = async (paths, change = () => {}) => {
    const w = cloned(started()), a = w.laptop;
    a.put("x.txt", "x\n"); await saved(a);
    const vault = (args, input) => execFileSync("git", ["--git-dir", w.vault, ...args], { env: a.env, input, encoding: "utf8" }).trim();
    const ref = "refs/trantor/carry/" + carryMachine(a.env), manifest = JSON.parse(vault(["show", `${ref}/manifest:manifest.json`]));
    const blob = vault(["hash-object", "-w", "--stdin"], "owned\n"), link = vault(["hash-object", "-w", "--stdin"], w.root);
    const tree = path => {
      const [name, ...rest] = path.split("/");
      return rest.length ? `40000 tree ${vault(["mktree"], tree(rest.join("/")))}\t${name}\n` : `${name === "LINK" ? "120000" : "100644"} blob ${name === "LINK" ? link : blob}\t${name}\n`;
    };
    if (paths.length) {
      manifest.work = vault(["mktree"], paths.map(tree).join(""));
      manifest.workCommit = vault(["commit-tree", manifest.work, "-p", manifest.indexCommit, "-m", "x"]);
      vault(["update-ref", `${ref}/work`, manifest.workCommit]);
    }
    change(manifest);
    const note = vault(["hash-object", "-w", "--stdin"], JSON.stringify(manifest));
    vault(["update-ref", `${ref}/manifest`, vault(["commit-tree", vault(["mktree"], `100644 blob ${note}\tmanifest.json\n`), "-m", "x"])]);
    const row = await untouched(w.desk, () => w.desk.restore());
    assert.ok(!existsSync(join(w.root, "desk", "projects", "owned")) && !existsSync(join(w.root, "owned")));
    return row;
  };
  for (const path of ["../owned", ".git/hooks/post-checkout", ".GIT/config", "sub/.git/config", "git~1/config", ".g\u200cit/config", "a/../../owned"]) {
    assert.match(ok(await forge([path]), "error").message, /not safe to write|failed/, path);
  }
  assert.match(ok(await forge([], m => { m.branch = "../../hooks/x"; }), "error").message, /not valid/);
  assert.match(ok(await forge([], m => { m.branch = "--upload-pack=x"; }), "error").message, /not valid/);
  assert.match(ok(await forge([], m => { m.schema = 2; }), "error").message, /newer Trantor/);
  assert.match(ok(await forge([], m => { m.project = "another"; }), "error").message, /another project/);
  assert.match(ok(await forge([], m => { m.index = m.head; }), "error").message, /does not match/);
});

test("an ignored link in the target is never followed", async () => {
  const w = cloned(started()), b = w.desk, outside = join(w.root, "outside");
  mkdirSync(outside); execFileSync("ln", ["-s", outside, b.at("ignored")]);
  w.laptop.put("ignored/file.txt", "x\n"); w.laptop.git("add", "-f", "ignored/file.txt"); await saved(w.laptop);
  b.put(".git/info/exclude", "ignored\n");
  ok(await untouched(b, () => b.restore()), "decision");
  assert.ok(!existsSync(join(outside, "file.txt"))); assert.ok(lstatSync(b.at("ignored")).isSymbolicLink());
});

test("a new checkout keeps the full history when it saves in turn", async () => {
  const w = started(), a = w.laptop, b = w.desk;
  a.put(".env.example", "PLACE=\n"); a.git("add", "-A"); a.git("commit", "-qm", "example"); a.git("push", "-q"); a.put("x.txt", "x\n");
  await saved(a); ok(await b.restore(), "restored");
  b.put("y.txt", "y\n");
  const row = await saved(b);
  assert.deepEqual(row.held, []); assert.equal(row.manifest.head, a.git("rev-parse", "HEAD"));
  ok(await a.restore(), "restored"); assert.equal(a.read("y.txt"), "y\n");
});

test("cleaning up or moving the checkout does not break the next save or restore", async () => {
  const w = started(), a = w.laptop, b = w.desk;
  a.git("checkout", "-qb", "gone"); a.git("commit", "-q", "--allow-empty", "-m", "gone"); a.put("x.txt", "x\n"); await saved(a);
  ok(await b.restore(), "restored"); b.put("y.txt", "y\n"); await saved(b); ok(await a.restore(), "restored"); await saved(a);
  a.git("checkout", "-q", "-f", "main"); a.git("branch", "-D", "gone"); a.git("reflog", "expire", "--expire=now", "--all"); a.git("gc", "-q", "--prune=now");
  await saved(a);
  ok(await a.restore({ from: "desk" }), "decision");
  execFileSync("mv", [a.dir, `${a.dir}-moved`]);
  const moved = await a.save({ dir: `${a.dir}-moved`, force: true });
  ok(moved, "saved");
});
