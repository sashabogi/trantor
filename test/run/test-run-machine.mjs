#!/usr/bin/env node
// #18253: a job on the other machine: what is copied, installed, printed and brought back, and when it stays here.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runWorld } from "../lib/run-world.mjs";

const sh = text => ["--", "sh", "-c", text];

test("the present files travel, what is deleted here goes there, what the job made stays", async t => {
  const world = runWorld(t);
  for (const path of ["a/one.txt", "a/deep/two.txt", "bin/tool.sh", ".env", "swap"]) world.put(`project/${path}`, path);
  world.put("project/bin/tool.sh", "#!/bin/sh\necho tool ran\n", 0o755);
  world.put("project/ignored.txt", "secret");
  symlinkSync("missing", world.at("project/dangling"));
  world.git("add", "a");
  const first = await world.run(sh("mkdir -p node_modules/x a/deep/cache && echo made > node_modules/x/i.js && echo c > a/deep/cache/c && ./bin/tool.sh"));
  assert.equal(first.code, 0, first.err);
  assert.equal(first.out, "tool ran\n");
  assert.match(first.err, /^trantor run: running on Build box$/m);
  const tree = world.tree();
  for (const path of ["a/one.txt", "a/deep/two.txt"]) assert.equal(readFileSync(join(tree, path), "utf8"), path);
  for (const path of [".env", "ignored.txt", ".git"]) assert.equal(existsSync(join(tree, path)), false, path);
  assert.equal(readlinkSync(join(tree, "dangling")), "missing");

  world.put("project/a/one.txt", "A/ONE.TXT");
  for (const path of ["a/deep/two.txt", "bin", "dangling", "swap"]) rmSync(world.at("project", path), { recursive: true });
  world.put("project/swap/inner.txt", "now a folder");
  world.put("project/dangling", "now a file");
  const second = await world.run(sh("cat a/one.txt swap/inner.txt dangling node_modules/x/i.js a/deep/cache/c"));
  assert.equal(second.out, "A/ONE.TXTnow a foldernow a filemade\nc\n", second.err);
  for (const path of ["a/deep/two.txt", "bin"]) assert.equal(existsSync(join(tree, path)), false, path);
});

test("a deletion never follows a link the job put in the place of a folder", async t => {
  const world = runWorld(t);
  world.put("project/data/keep.txt", "x");
  world.put("outside/keep.txt", "not ours");
  await world.run(sh(`rm -r data && ln -s '${world.at("outside")}' data`));
  rmSync(world.at("project/data"), { recursive: true });
  assert.equal((await world.run(sh("true"))).code, 0);
  assert.equal(world.read("outside/keep.txt"), "not ours");
});

test("the command's exit code, both output streams and its folder", async t => {
  const world = runWorld(t);
  world.put("project/sub/x.txt", "");
  const got = await world.run(sh("pwd; echo oops >&2; exit 7"), { cwd: "project/sub" });
  assert.equal(got.code, 7);
  assert.match(got.out, /\/tree\/sub\n$/);
  assert.match(got.err, /^oops$/m);
  assert.doesNotMatch(got.out + got.err, /welcome/);
  assert.equal((await world.run(["--", "no-such-command"])).code, 127);
  const killed = await world.run(sh("kill -9 $$"));
  assert.equal(killed.code, 137);
});

test("results come back after success and after failure, but never an old one after a failure", async t => {
  const world = runWorld(t);
  world.put("project/keep.txt", "");
  const good = await world.run(["--get", "out dir", "--get", "one.txt", ...sh("mkdir -p 'out dir/n' && echo 1 > 'out dir/n/a' && echo 2 > one.txt && ln -s /etc/hosts 'out dir/bad'")]);
  assert.equal(good.code, 0, good.err);
  assert.deepEqual([world.read("project/out dir/n/a"), world.read("project/one.txt")], ["1\n", "2\n"]);
  assert.equal(world.has("project/out dir/bad"), false);
  for (const path of ["out dir", "one.txt"]) rmSync(world.at("project", path), { recursive: true });
  const bad = await world.run(["--json", "--get", "one.txt", "--get", "report.txt", ...sh("echo why > report.txt; exit 3")]);
  assert.equal(bad.code, 3);
  assert.equal(world.read("project/report.txt"), "why\n");
  assert.equal(world.has("project/one.txt"), false, "the one of the run before");
  const answer = JSON.parse(bad.out);
  assert.deepEqual([answer.ok, answer.exitCode, answer.machine, answer.got, answer.missing], [false, 3, "buildbox", ["report.txt"], ["one.txt"]]);
  const none = await world.run(["--get", "nothing", ...sh("true")]);
  assert.equal(none.code, 1);
  assert.match(none.err, /--get found nothing at nothing/);
  const outside = await world.run(["--get", "../x", ...sh("touch ran")]);
  assert.equal(outside.code, 2);
  assert.match(outside.err, /outside the project/);
});

test("--env passes a value by its name, on no command line and in no output", async t => {
  const world = runWorld(t), secret = "value-nobody-may-see";
  const got = await world.run(["--env", "SECRET_FOR_JOB", ...sh('printf %s "$SECRET_FOR_JOB" | wc -c')], { extra: { SECRET_FOR_JOB: secret } });
  assert.equal(got.out.trim(), String(secret.length), got.err);
  assert.equal((await world.run(sh('printf %s "$SECRET_FOR_JOB" | wc -c'), { extra: { SECRET_FOR_JOB: secret } })).out.trim(), "0");
  assert.doesNotMatch(got.err + world.read("ssh.log"), new RegExp(secret));
});

test("packages are installed on the first run and when the lockfile changes", async t => {
  const world = runWorld(t);
  world.put("bin/npm", `#!/bin/sh\necho "$@" >> '${world.at("npm.log")}'\n[ -f '${world.at("npm-fails")}' ] && { echo "no such package"; exit 9; }\nmkdir -p node_modules\n`, 0o755);
  world.put("project/package.json", "{}");
  world.put("project/package-lock.json", "{}");
  const installs = () => world.read("npm.log").trim().split("\n");
  const first = await world.run(sh("ls -d node_modules"));
  assert.equal(first.out, "node_modules\n", first.err);
  assert.match(first.err, /installing packages with npm ci \(first run\)/);
  const second = await world.run(sh("true"));
  assert.doesNotMatch(second.err, /installing/);
  assert.deepEqual(installs(), ["ci"]);
  world.put("project/package-lock.json", '{"new":1}');
  world.put("npm-fails", "");
  const failed = await world.run(sh("echo ran"));
  assert.equal(failed.code, 9);
  assert.equal(failed.out, "");
  assert.match(failed.err, /no such package[\s\S]*installing packages failed with exit code 9, so the command did not run/);
  rmSync(world.at("npm-fails"));
  assert.match((await world.run(sh("true"))).err, /installing packages/);
  assert.equal(installs().length, 3);
});

test("a job stays here with one line why, unless the machine was named", async t => {
  const world = runWorld(t);
  world.put("project/f", "");
  const place = async (args = []) => { const got = await world.run([...args, ...sh("pwd")]); return { ...got, here: got.out.trim() === world.at("project") }; };
  world.put("down", "");
  const down = await place();
  assert.ok(down.here && down.code === 0, down.err);
  assert.match(down.err, /^trantor run: running on this machine: Build box cannot be used: .*Connection refused$/m);
  const named = await place(["--machine", "buildbox"]);
  assert.deepEqual([named.code, named.out], [1, ""]);
  assert.match(named.err, /Build box cannot be used/);
  rmSync(world.at("down"));
  assert.ok((await place(["--machine", "here"])).here);
  assert.match((await place(["--machine", "attic"])).err, /attic is not an added machine/);

  const low = runWorld(t, { freePct: 5 });
  low.put("project/f", "");
  const little = await low.run(["--json", ...sh("true")]);
  assert.match(little.err, /Build box has 819 MB of memory free, less than the 2048 MB in runMinFreeMb/);
  assert.deepEqual([JSON.parse(little.out).machine, /819 MB/.test(JSON.parse(little.out).fallbackReason)], ["laptop", true]);
  assert.match((await low.run(["--machine", "buildbox", ...sh("pwd")])).out, /\/tree\n$/);

  const small = runWorld(t, { freePct: 5, config: { runMinFreeMb: 500 } });
  small.put("project/f", "");
  assert.match((await small.run(sh("pwd"))).out, /\/tree\n$/);
  const none = runWorld(t, { config: { seatMachine: "" } });
  assert.match((await none.run(sh("true"))).err, /running on this machine: no default machine is set/);
});

test("folders without use for 14 days go, and only ours", async t => {
  const world = runWorld(t), day = 24 * 60 * 60_000;
  world.put("project/f", "");
  await world.run(sh("true"));
  const put = (name, usedAt) => {
    mkdirSync(join(world.runs, name, "tree"), { recursive: true });
    if (usedAt) writeFileSync(join(world.runs, name, ".trantor-run.json"), JSON.stringify({ trantorRun: 1, usedAt }));
  };
  put("old-000000000000", Date.now() - 15 * day);
  put("recent-000000000000", Date.now() - 13 * day);
  put("unmarked");
  utimesSync(join(world.runs, "unmarked"), 1, 1);
  mkdirSync(world.at("outside"));
  writeFileSync(world.at("outside/.trantor-run.json"), JSON.stringify({ trantorRun: 1, usedAt: 1 }));
  symlinkSync(world.at("outside"), join(world.runs, "link"));
  assert.equal((await world.run(sh("true"))).code, 0);
  const left = ["old-000000000000", "recent-000000000000", "unmarked", "link"].filter(name => existsSync(join(world.runs, name)));
  assert.deepEqual(left, ["recent-000000000000", "unmarked", "link"]);
  assert.ok(world.has("outside/.trantor-run.json"));
});
