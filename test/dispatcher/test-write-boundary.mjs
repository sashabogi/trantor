import { test } from "node:test";
import assert from "node:assert/strict";
import { userInfo } from "node:os";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { prepareBoundary as prepareLinux } from "../../lib/dispatcher/harness/boundary-linux.mjs";
import { createStop, prepareBoundary as prepareMac, seatbeltProfile } from "../../lib/dispatcher/harness/boundary-macos.mjs";
import { eventually } from "../lib/waits.mjs";

const output = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(output, { recursive: true });
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");

function fixture(t, name) {
  const work = mkdtempSync(join(output, name));
  const root = join(work, "repo");
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, "allowed.txt"), "initial\n");
  writeFileSync(join(root, "sentinel.txt"), "sentinel\n");
  writeFileSync(join(root, ".git", "config"), "readonly\n");
  symlinkSync("../sentinel.txt", join(root, "src", "relative-escape"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return { work, root, scratchRoot: join(work, "scratch") };
}

async function linuxBoundary(t) {
  const fixtureData = fixture(t, "write-linux-");
  const cgroupRoot = `/sys/fs/cgroup/trantor-dispatcher-test-${process.pid}-${Date.now()}`;
  const boundary = await prepareLinux({ root: fixtureData.root, scratchRoot: fixtureData.scratchRoot,
    cgroupRoot,
    claims: [{ kind: "file", key: "allowed.txt", mode: "write" },
      { kind: "tree", key: "src", mode: "write" }] }, "boundary-test", 1);
  t.after(async () => {
    await boundary.cleanup();
    rmSync(cgroupRoot, { recursive: true, force: true });
  });
  return { ...fixtureData, boundary };
}

const denied = result => assert.notEqual(result.code, 0, result.stdout + result.stderr);

test("Linux bwrap/cgroup boundary permits claims and denies shell, alias, network and metadata escapes", {
  skip: process.platform === "linux" ? false : "Linux-only boundary; run on remotehost",
}, async t => {
  const { root, boundary } = await linuxBoundary(t);
  const sentinelBefore = hash(join(root, "sentinel.txt"));
  const gitBefore = hash(join(root, ".git", "config"));
  assert.equal(boundary.backend, "linux");
  assert.match(boundary.capabilityTestDigest, /^sha256:/);
  const allowed = await boundary.run(process.execPath, ["-e", `
    const fs = require("node:fs");
    fs.writeFileSync("/repo/allowed.txt", "allowed");
    fs.writeFileSync("/repo/src/new.txt", "new");
    fs.renameSync("/repo/src/new.txt", "/repo/src/renamed.txt");
  `]);
  assert.equal(allowed.code, 0, allowed.stderr);
  assert.equal(readFileSync(join(root, "allowed.txt"), "utf8"), "allowed");
  assert.equal(readFileSync(join(root, "src", "renamed.txt"), "utf8"), "new");
  denied(await boundary.run("/bin/sh", ["-c", "printf escape > /repo/sentinel.txt"]));
  denied(await boundary.run("/bin/sh", ["-c", "printf escape > /repo/.git/config"]));
  denied(await boundary.run(process.execPath, ["-e",
    "require('node:fs').writeFileSync('/repo/src/relative-escape', 'escape')"]));
  denied(await boundary.run(process.execPath, ["-e", `
    const fs = require("node:fs");
    fs.writeFileSync("/repo/allowed.tmp", "atomic");
    fs.renameSync("/repo/allowed.tmp", "/repo/allowed.txt");
  `]));
  denied(await boundary.run(process.execPath, ["-e",
    "require('node:fs').renameSync('/repo/src/renamed.txt', '/repo/sentinel.txt')"]));
  denied(await boundary.run(process.execPath, ["-e",
    "require('node:fs').linkSync('/repo/sentinel.txt', '/repo/src/hard-escape')"]));
  const network = await boundary.run(process.execPath, ["-e", `
    const net = require("node:net");
    const socket = net.connect(80, "192.0.2.1");
    socket.on("error", () => process.exit(0));
    socket.on("connect", () => process.exit(2));
    setTimeout(() => process.exit(3), 2000);
  `]);
  assert.equal(network.code, 0, network.stderr);
  assert.equal(hash(join(root, "sentinel.txt")), sentinelBefore);
  assert.equal(hash(join(root, ".git", "config")), gitBefore);
  const proof = await boundary.stop();
  assert.deepEqual([proof.stopped, proof.containmentEmpty], [true, true]);
});

test("Linux cancellation kills an orphan before private scratch cleanup", {
  skip: process.platform === "linux" ? false : "Linux-only boundary; run on remotehost",
}, async t => {
  const { boundary } = await linuxBoundary(t);
  const handle = await boundary.start(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const child = spawn(process.execPath, ["-e",
      "setTimeout(() => require('node:fs').writeFileSync('/scratch/orphan', 'alive'), 5000)"], {
      detached: true, stdio: "ignore"
    });
    fs.writeFileSync("/scratch/child.pid", String(child.pid));
    setInterval(() => {}, 1000);
  `]);
  await eventually(() => existsSync(join(boundary.scratch, "child.pid")), "the orphan to be started");
  const proof = await boundary.stop();
  assert.equal(proof.containmentEmpty, true);
  assert.equal(proof.stopped, true);
  await handle.completion;
  // A survivor gets a moment to write: nothing should happen, so there is no result to wait for.
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(existsSync(join(boundary.scratch, "orphan")), false);
});

test("hard-linked writable files and symlink escapes fail Linux qualification", {
  skip: process.platform === "linux" ? false : "Linux-only boundary; run on remotehost",
}, async t => {
  const { root, work, scratchRoot } = fixture(t, "write-links-");
  rmSync(join(root, "allowed.txt"));
  linkSync(join(root, "sentinel.txt"), join(root, "allowed.txt"));
  await assert.rejects(prepareLinux({ root, scratchRoot,
    cgroupRoot: `/sys/fs/cgroup/trantor-link-test-${process.pid}`,
    claims: [{ kind: "file", key: "allowed.txt", mode: "write" }] }, "hard-link", 1),
    error => error.code === "claims_invalid");
  rmSync(join(root, "allowed.txt"));
  writeFileSync(join(root, "allowed.txt"), "initial\n");
  symlinkSync("/", join(root, "src", "root-link"));
  await assert.rejects(prepareLinux({ root, scratchRoot,
    cgroupRoot: `/sys/fs/cgroup/trantor-link-test-${process.pid}`,
    claims: [{ kind: "tree", key: "src/root-link", mode: "write" }] }, "symlink", 1),
    error => error.code === "claims_invalid");
  assert.equal(hash(join(root, "sentinel.txt")), createHash("sha256").update("sentinel\n").digest("hex"));
  rmSync(join(work, "scratch"), { recursive: true, force: true });
});

test("macOS Seatbelt profile denies by default and grants no implicit atomic-save parent", () => {
  const profile = seatbeltProfile("/repo", [{ kind: "file", key: "allowed.txt", mode: "write" }],
    "/scratch", "org.trantor.attempt-proxy");
  assert.match(profile, /\(deny default\)/);
  assert.match(profile, /\(literal "\/repo\/allowed.txt"\)/);
  assert.doesNotMatch(profile, /file-write\* \(subpath "\/repo"\)/);
  assert.match(profile, /deny network\*/);
  assert.match(profile, /deny appleevent-send/);
  assert.doesNotMatch(profile, /mach-privileged-port/);
  assert.match(profile, /subpath "\/private\/var\/db\/dyld"/);
  assert.match(profile, /subpath "\/System\/Volumes\/Preboot\/Cryptexes"/);
  assert.match(profile, /org\.trantor\.attempt-proxy/);
});

test("macOS Seatbelt grants external install prefixes read and execute access only", () => {
  const profile = seatbeltProfile("/repo", [], "/scratch", undefined, ["/tmp/toolcache/node"]);
  assert.match(profile, /file-read\* file-read-metadata file-map-executable \(subpath "\/tmp\/toolcache\/node"\)/);
  assert.match(profile, /\(allow process-exec \(subpath "\/tmp\/toolcache\/node"\)\)/);
  assert.doesNotMatch(profile, /file-write\* \(subpath "\/tmp\/toolcache\/node"\)/);
});

test("macOS stop ignores EPERM from both kill paths and still proves containment", async t => {
  const handle = { pid: 424242, identity: null };
  let live = true;
  const rows = () => live
    ? [{ pid: handle.pid, parent: 1, group: handle.pid, start: "before stop" }]
    : [];
  const kill = t.mock.method(process, "kill", () => {
    live = false;
    const error = new Error("operation not permitted");
    error.code = "EPERM";
    throw error;
  });
  const stop = createStop(new Set([handle]), "attempt-eperm-1", rows);
  const proof = await stop();
  assert.deepEqual(kill.mock.calls.map(call => call.arguments),
    [[handle.pid, "SIGKILL"], [-handle.pid, "SIGKILL"]]);
  assert.deepEqual([proof.stopped, proof.containmentEmpty], [true, true]);
});

test("macOS sandbox-exec boundary permits claims and denies writes and orphan survival", {
  skip: process.platform === "darwin" ? false : "UNTESTED on Linux seat; run on the Mac",
}, async t => {
  const { root, scratchRoot } = fixture(t, "write-macos-");
  const boundary = await prepareMac({ root, scratchRoot, executionIdentity: userInfo().username,
    testOnly: true, claims: [{ kind: "file", key: "allowed.txt", mode: "write" },
      { kind: "tree", key: "src", mode: "write" }] }, "mac-boundary-test", 1);
  t.after(() => boundary.cleanup());
  const before = hash(join(root, "sentinel.txt"));
  const escaped = path => JSON.stringify(join(root, path));
  const allowed = await boundary.run(process.execPath, ["-e", `
    const fs = require("node:fs");
    fs.writeFileSync(${escaped("allowed.txt")}, "allowed");
    fs.writeFileSync(${escaped("src/new.txt")}, "new");
  `]);
  assert.equal(allowed.code, 0, allowed.stderr);
  denied(await boundary.run("/bin/sh", ["-c", `printf escape > ${escaped("sentinel.txt")}`]));
  denied(await boundary.run(process.execPath, ["-e",
    `require('node:fs').writeFileSync(${escaped("src/relative-escape")}, 'escape')`]));
  const handle = await boundary.start(process.execPath, ["-e", `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e",
      "setTimeout(() => require('node:fs').writeFileSync(process.env.HOME + '/orphan', 'alive'), 5000)"], {
      detached: true, stdio: "ignore"
    });
    setInterval(() => {}, 1000);
  `]);
  const proof = await boundary.stop();
  await handle.completion;
  assert.equal(proof.stopped, true);
  assert.equal(proof.containmentEmpty, true);
  assert.equal(existsSync(join(boundary.scratch, "home", "orphan")), false);
  assert.equal(hash(join(root, "sentinel.txt")), before);
});

test("macOS boundary executes node from an external prefix without granting writes", {
  skip: process.platform === "darwin" ? false : "UNTESTED on Linux seat; run on the Mac",
}, async t => {
  const { work, root, scratchRoot } = fixture(t, "write-macos-prefix-");
  const prefix = join(work, "external-node");
  const sourceNode = realpathSync(process.execPath);
  cpSync(dirname(dirname(sourceNode)), prefix, { recursive: true });
  const bin = join(prefix, "bin");
  const node = join(bin, "node");
  chmodSync(node, 0o755);
  const boundary = await prepareMac({ root, scratchRoot, executionIdentity: userInfo().username,
    testOnly: true, claims: [{ kind: "file", key: "allowed.txt", mode: "write" }] }, "mac-prefix-test", 1);
  t.after(() => boundary.cleanup());
  const direct = await boundary.run(node, ["-e",
    `require("node:fs").writeFileSync(${JSON.stringify(join(root, "allowed.txt"))}, "direct")`]);
  assert.equal(direct.code, 0, direct.stderr);
  assert.equal(readFileSync(join(root, "allowed.txt"), "utf8"), "direct");
  const script = join(bin, "run-node");
  writeFileSync(script, `#!/usr/bin/env node\nprocess.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(join(root, "allowed.txt"))}, "shebang");\n`);
  chmodSync(script, 0o755);
  const interpreted = await boundary.run(script, [], { env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin` } });
  assert.equal(interpreted.code, 0, interpreted.stderr);
  assert.equal(readFileSync(join(root, "allowed.txt"), "utf8"), "shebang");
  const deniedPath = join(prefix, "denied.txt");
  denied(await boundary.run(node, ["-e",
    `require("node:fs").writeFileSync(${JSON.stringify(deniedPath)}, "escape")`]));
  assert.equal(existsSync(deniedPath), false);
});
