#!/usr/bin/env node
// #18253: the parts of `trantor run` that decide without starting anything.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { runWorld } from "../lib/run-world.mjs";
import { findLock } from "../../lib/run/deps.mjs";
import { checkoutKey, projectFiles, resultPath, settle } from "../../lib/run/files.mjs";
import { eventFilter } from "../../lib/run/link.mjs";
import { parseLimit, parseRunArgs } from "../../lib/run/options.mjs";
import { freeMemory } from "../../lib/run/place.mjs";
import { moduleFiles } from "../../lib/run/ship.mjs";

test("the command line", () => {
  const got = parseRunArgs(["--machine", "buildbox", "--get", "a", "--get", "b", "--timeout", "90s", "--env", "TOKEN", "--json", "--", "npm", "test", "--", "--json"], { TOKEN: "x" });
  assert.deepEqual(got.command, ["npm", "test", "--", "--json"]);
  assert.deepEqual([got.machine, got.get, got.limitMs, got.env, got.json], ["buildbox", ["a", "b"], 90_000, { TOKEN: "x" }, true]);
  assert.equal(parseRunArgs(["--", "true"]).limitMs, 30 * 60_000);
  // #19113: --wait bounds how long a run waits for a free machine; 0s refuses at once.
  assert.equal(parseRunArgs(["--", "true"]).waitMs, 600_000);
  assert.equal(parseRunArgs(["--wait", "0s", "--", "true"]).waitMs, 0);
  assert.equal(parseRunArgs(["--wait", "1h", "--", "true"]).waitMs, 3_600_000);
  assert.throws(() => parseRunArgs(["--wait", "later", "--", "true"], {}), /--wait takes a time/);
  for (const [args, message] of [
    [["npm", "test"], /put the command after --, for example: trantor run -- npm test/], [["--"], /no command/], [["--fast", "--", "x"], /unknown flag '--fast'/],
    [["--get", "--", "x"], /--get needs a value/], [["--env", "A=b", "--", "x"], /never its value/], [["--env", "NOT_SET", "--", "x"], /not set here/],
  ]) assert.throws(() => parseRunArgs(args, {}), message);
  assert.equal(parseLimit("2h"), 7_200_000);
  for (const bad of ["", "30", "0m", "-1m", "25h", "1d"]) assert.throws(() => parseLimit(bad), /90s, 30m or 2h/);
});

test("events are cut out of the output wherever the pipe splits them", async () => {
  const bytes = Buffer.concat([Buffer.from("welcome\n\x1etok:{\"ready\":1}\nü one\x1e"), Buffer.from("two\x1etok:{\"done\":2}\n\x1eto")]);
  for (let size = 1; size <= bytes.length; size++) {
    const events = [], out = [], filter = eventFilter("tok", event => events.push(event));
    filter.pipe(new PassThrough()).on("data", chunk => out.push(chunk));
    for (let at = 0; at < bytes.length; at += size) filter.write(bytes.subarray(at, at + size));
    await new Promise(done => filter.end(done));
    await new Promise(done => setImmediate(done));
    assert.deepEqual(events, [{ ready: 1 }, { done: 2 }], `pieces of ${size}`);
    assert.equal(Buffer.concat(out).toString(), "ü one\x1etwo\x1eto", `pieces of ${size}`);
  }
});

test("the files of a checkout: present ones, links apart, never ignored or environment files", t => {
  const world = runWorld(t), root = world.at("project");
  for (const path of ["kept.txt", "gone.txt", ".env", "sub/.env.local", ".env.example", "sp ace/ü'q.txt"]) world.put(`project/${path}`, path);
  world.git("add", "-Af");
  world.git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-qm", "x");
  world.put("project/new.txt", "untracked");
  world.put("project/ignored.txt", "no");
  world.put("project/node_modules/x/i.js", "no");
  symlinkSync("nowhere", world.at("project/dangling"));
  rmSync(world.at("project/gone.txt"));
  mkdirSync(world.at("project/other"));
  world.git("init", "-q", "other");
  world.put("project/other/theirs.txt", "a repository of its own");
  const { files, links, newest } = projectFiles(root);
  assert.deepEqual(files.sort(), [".env.example", ".gitignore", "kept.txt", "new.txt", "sp ace/ü'q.txt"].sort());
  assert.deepEqual(links, [["dangling", "nowhere"]]);
  assert.ok(newest > 0);
});

test("a file changed in this second is copied once the second is over", async () => {
  const began = Date.now();
  await settle(began - 5000, began);
  assert.ok(Date.now() - began < 100);
  await settle(began, began);
  assert.ok(Math.floor(Date.now() / 1000) > Math.floor(began / 1000));
});

test("results come back only into the project", t => {
  const world = runWorld(t), root = world.at("project");
  mkdirSync(world.at("project/sub"));
  mkdirSync(world.at("elsewhere"));
  symlinkSync(world.at("elsewhere"), world.at("project/out"));
  assert.equal(resultPath(root, world.at("project/sub"), "shot.png"), "sub/shot.png");
  assert.equal(resultPath(root, world.at("project/sub"), "../new/dir/x"), "new/dir/x");
  assert.equal(resultPath(root, root, "..odd"), "..odd");
  for (const [path, message] of [["../x", /outside the project/], ["/etc/hosts", /outside the project/], [".", /not the whole project/],
    ["out/x", /goes through a link/], ["out", /goes through a link/], [".git/config", /never brought back/], ["sub/.env", /never brought back/]])
    assert.throws(() => resultPath(root, root, path), message, path);
});

test("one folder per project and checkout", () => {
  const key = checkoutKey("my.app/x", "/w/a", "laptop");
  assert.match(key, /^my-app-x-[0-9a-f]{12}$/);
  assert.equal(key, checkoutKey("my.app/x", "/w/a", "laptop"));
  assert.notEqual(key, checkoutKey("my.app/x", "/w/b", "laptop"));
  assert.notEqual(key, checkoutKey("my.app/x", "/w/a", "desk"));
});

test("the nearest lockfile decides how packages are installed", t => {
  const world = runWorld(t), tree = world.at("project"), app = world.at("project/app/src");
  mkdirSync(app, { recursive: true });
  assert.equal(findLock(tree, app), null);
  writeFileSync(world.at("yarn.lock"), "");
  assert.equal(findLock(tree, app), null, "never above the project");
  world.put("project/pnpm-lock.yaml", "a");
  assert.deepEqual(findLock(tree, app).args, ["install", "--frozen-lockfile"]);
  world.put("project/app/package-lock.json", "{}");
  assert.deepEqual([findLock(tree, app).tool, findLock(tree, app).args, findLock(tree, app).dir], ["npm", ["ci"], world.at("project/app")]);
  world.put("project/app/src/yarn.lock", "__metadata:\n");
  assert.deepEqual(findLock(tree, app).args, ["install", "--immutable"]);
  world.put("project/app/src/yarn.lock", "# THIS IS AN AUTOGENERATED FILE.\n# yarn lockfile v1\n");
  assert.deepEqual(findLock(tree, app).args, ["install", "--frozen-lockfile"]);
});

test("free memory is read from the health beat, and unknown on a Mac", () => {
  assert.equal(freeMemory({ memTotal: 1000, memPressurePct: 75 }, "Linux"), 250);
  assert.equal(freeMemory({ memTotal: 1000, memPressurePct: 100 }, "Darwin"), null);
  assert.equal(freeMemory({ memTotal: 1000, memPressurePct: null }, "Linux"), null);
  assert.equal(freeMemory(undefined, "Linux"), null);
});

test("the runner travels with all it imports, and with nothing from node_modules", () => {
  const files = moduleFiles();
  for (const path of ["lib/run/runner.mjs", "lib/run/watch.mjs", "lib/process-tree.mjs", "lib/heavy-gate.mjs", "lib/file-lock.mjs", "lib/seat-checks/process.mjs"]) assert.ok(files.includes(path), path);
  assert.ok(files.length < 25, String(files.length));
});
