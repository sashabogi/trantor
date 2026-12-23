import { FAKE_SECRET, PROJECT, allContent, cloned, ok, saved, started } from "./_world.mjs";
import { interrupt } from "./_interrupt.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireNotProjectRemote, parseRemote } from "../../lib/carry/remote.mjs";

const cli = fileURLToPath(new URL("../../bin/cli.mjs", import.meta.url));
const run = (m, ...args) => execFileSync(process.execPath, [cli, "carry", ...args], {
  env: m.env, cwd: m.home, encoding: "utf8", timeout: 45000, stdio: ["ignore", "pipe", "pipe"],
});
test("8 omissions are not deletions", async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put("notes", "needed"); a.put("draft", "local"); a.put("gone", "temporary");
  await saved(a); ok(await b.restore(), "restored");
  b.put(".gitignore", "notes\n"); b.put("draft", FAKE_SECRET); rmSync(b.at("gone"));
  const { manifest } = await saved(b);
  const row = await a.restore();
  assert.equal(a.read("notes"), "needed"); assert.equal(a.read("draft"), "local");
  assert.deepEqual(manifest.deleted, ["gone"]);
  assert.ok(["restored", "decision"].includes(row.status));
});

test("9 backup commands recover offline on success and error", async () => {
  const { laptop: a, desk: b, vault } = cloned(started());
  a.put("README.txt", "new"); a.git("add", "-A"); await saved(a);
  const failed = await interrupt(b, "typing");
  assert.match(failed.message, /trantor carry backups/);
  b.put("README.txt", "hello\n");
  const output = run(b, "restore", PROJECT, "--quiet");
  assert.match(output, /trantor carry backups/);
  rmSync(vault, { recursive: true });
  const listing = JSON.parse(run(b, "backups", PROJECT, "--json")).projects[0];
  assert.ok(listing.backups.length >= 2);
  const backup = listing.backups.at(-1);
  assert.ok(existsSync(backup.dir));
  const row = JSON.parse(run(b, ...backup.command.split(" ").slice(2), "--json")).projects[0];
  assert.equal(readFileSync(join(row.dir, "README.txt"), "utf8"), "hello\n");
  assert.equal(b.read("README.txt"), "new");
  const removed = JSON.parse(run(b, "backups", PROJECT, "--remove", backup.id, "--json")).projects[0];
  ok(removed, "ok"); assert.ok(!(JSON.parse(run(b, "backups", PROJECT, "--json")).projects[0].backups.some(row => row.id === backup.id)));
});

test("10 clean filters never leak raw edits", async () => {
  const { laptop: a, vault } = started();
  a.git("config", "filter.private.clean", "sed 's/.*/filtered/'");
  a.put(".gitattributes", "*.lockbox filter=private\n");
  a.put("x.lockbox", "first"); a.git("add", "-A"); a.git("commit", "-qm", "filter");
  a.git("config", "--unset", "filter.private.clean");
  a.put("stage.lockbox", "staged-marker"); a.git("add", "stage.lockbox");
  a.git("config", "filter.private.clean", "sed 's/.*/filtered/'");
  a.put("x.lockbox", "plaintext-marker\nnext"); a.put("u.lockbox", "untracked-marker");
  const row = await saved(a);
  assert.doesNotMatch(allContent(vault, a.env), /plaintext-marker|untracked-marker/);
  assert.match(allContent(vault, a.env), /staged-marker/); // The owner staged this before configuring the filter.
});

test("11 push all excludes parked edits", async () => {
  const { laptop: a, desk: b, origin } = cloned(started());
  a.put("mine", "private-marker"); await saved(a);
  b.put("mine", "different");
  const result = ok(await b.restore(), "decision");
  b.git("push", "-q", "--all", "origin");
  assert.doesNotMatch(allContent(origin, b.env), /private-marker/);
  assert.match(result.branch, /^refs\/trantor\//);
  assert.equal(b.git("--git-dir", result.store, "show", result.branch + ":mine"), "private-marker");
});

test("12 ssh aliases and home relative remotes", async () => {
  const { laptop: a } = started();
  a.env.CARRY_TEST_HOSTNAME = "box";
  const ctx = { env: a.env, deadline: Date.now() + 20000 };
  const remote = parseRemote("me@box:/srv/demo/repos/x.git", PROJECT);
  for (const url of ["me@box:repos/x.git", "ssh://me@box/~/repos/x.git", "alias:~/repos/x.git", "ssh://alias/srv/demo/repos/x.git"]) {
    a.git("remote", "set-url", "origin", url);
    await assert.rejects(() => requireNotProjectRemote(ctx, { root: a.dir }, remote, "box"), /own remotes/, url);
  }
});

test("13 secret names metadata and encodings stay local", async () => {
  const { laptop: a, vault } = started();
  const names = ["prod.env", ".dev.vars", "secrets.yaml", "secrets.yml", "plan.tfstate", FAKE_SECRET];
  for (const name of names) a.put(name, "hidden-marker");
  const seat = join(a.home, FAKE_SECRET);
  a.git("worktree", "add", "-qb", "secret/" + FAKE_SECRET, seat); writeFileSync(join(seat, "file"), "edit");
  writeFileSync(join(a.bus, "orch-sessions.txt"), PROJECT + "\t" + FAKE_SECRET + "\tcli\t\n");
  const values = [Buffer.from(FAKE_SECRET, "utf16le"), Buffer.from(FAKE_SECRET, "utf16le").swap16(),
    "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----", "AWS_SECRET_ACCESS_KEY=" + "a".repeat(40), "postgres://demo:pass@host/db"];
  values.forEach((data, i) => a.put("value" + i, data));
  const row = await saved(a);
  const content = allContent(vault, a.env);
  for (const value of ["hidden-marker", FAKE_SECRET, ...values]) assert.ok(!content.includes(Buffer.from(value).toString("latin1")));
  assert.ok(!JSON.stringify(row.manifest).includes(FAKE_SECRET));
  assert.ok(row.skipped.length >= names.length + values.length);
});

test("14 reports stash ignore submodule tag and LFS omissions", async () => {
  const { laptop: a, origin } = started();
  a.git("tag", "pending"); a.put("README.txt", "draft"); a.git("stash");
  a.put(".gitignore", ".env\n"); a.put(".env", "env-marker");
  a.git("submodule", "--quiet", "add", origin, "sub"); a.put("sub/local", "inside");
  a.put(".gitattributes", "*.psd filter=lfs\n");
  a.put("x.psd", "version https://git-lfs.github.com/spec/v1\noid sha256:" + "1".repeat(64) + "\nsize 2\n");
  a.git("add", "-A");
  const row = await saved(a);
  for (const word of [/stash/i, /\.env/, /dirty submodule/i, /tag/i, /unpushed.*LFS/i]) assert.match(row.notes.join(" "), word);
});

test("15 global ignore blocks before apply", async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put("notes.swp", "mine"); a.put("README.txt", "changed"); await saved(a);
  const path = join(b.home, "ignore");
  writeFileSync(path, "*.swp\n"); b.git("config", "--global", "core.excludesfile", path);
  const result = await b.restore();
  assert.equal(b.read("README.txt"), "hello\n"); assert.ok(!b.has("notes.swp"));
  assert.match(ok(result, "decision").decisions.join(), /ignore/);
});

test("16 branch prefix clash precedes writes", async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.git("checkout", "-qb", "feature/x"); a.put("README.txt", "incoming"); a.git("commit", "-qam", "feature");
  b.git("branch", "feature"); await saved(a);
  const result = await b.restore();
  assert.equal(b.read("README.txt"), "hello\n");
  assert.match(ok(result, "decision").decisions.join(), /feature/);
});

test("17 held staged bytes remain staged", async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put("new", "desk"); await saved(a);
  b.put("README.txt", FAKE_SECRET); b.git("add", "README.txt"); b.put("README.txt", "hello\n");
  const result = await b.restore();
  assert.equal(b.git("show", ":README.txt"), FAKE_SECRET);
  assert.match(ok(result, "decision").decisions.join(), /staged/);
});

test("18 hidden index flags survive restore", async () => {
  const { laptop: a, desk: b } = cloned(started());
  b.git("update-index", "--skip-worktree", "README.txt");
  b.git("update-index", "--assume-unchanged", "src/app.js");
  a.put("new", "desk"); await saved(a);
  ok(await b.restore(), "restored");
  assert.match(b.git("ls-files", "-v", "README.txt"), /^S /);
  assert.match(b.git("ls-files", "-v", "src/app.js"), /^h /);
});
