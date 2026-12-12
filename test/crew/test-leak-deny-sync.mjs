import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { upElsewhere } from "../../bin/crew/remote-up.mjs";
import { swapElsewhere } from "../../bin/crew/remote-swap.mjs";
import { swapOptions } from "../../bin/crew/swap.mjs";
import { syncLeakDeny } from "../../bin/crew/leak-deny-sync.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const work = mkdtempSync(join(out, "leak-deny-sync-"));
after(() => rmSync(work, { recursive: true, force: true }));

const wordA = ["zanzibar", "orchid", "fixture"].join("-");
const wordB = ["velvet", "compass", "token"].join("-");
const regexLine = "/" + ["cobalt", "zephyr"].join("-") + "-\\d+/i";
const regexMatch = ["cobalt", "zephyr", "42"].join("-");
const denyV1 = `# synthetic test deny list\n${wordA}\n${regexLine}\n$NOT_EXPANDED\n`;
const denyV2 = `# synthetic test deny list v2\n${wordA}\n${wordB}\n${regexLine}\n`;
const sensitiveTokens = [wordA, wordB, regexLine, regexMatch, "$NOT_EXPANDED"];

function createFakeSsh(binDir) {
  mkdirSync(binDir, { recursive: true });
  const script = `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const argv = process.argv.slice(2);
const stdin = readFileSync(0);
const logFile = process.env.FAKE_SSH_LOG;
if (logFile) {
  appendFileSync(logFile, JSON.stringify({ argv, stdinBytes: stdin.length }) + "\\n");
}
const remoteCmd = argv.at(-1) || "";
const mode = process.env.FAKE_SSH_MODE || "";

if (remoteCmd.startsWith("sh -c ")) {
  if (mode === "fail-hash" && remoteCmd.includes("HASH:")) {
    process.stderr.write("Permission denied (publickey)\\n");
    process.exit(255);
  }
  if (mode === "fail-write" && remoteCmd.includes("mktemp")) {
    process.stderr.write("No space left on device\\n");
    process.exit(1);
  }
  if (mode === "fail-write-echo" && remoteCmd.includes("mktemp")) {
    process.stderr.write("remote echoed: " + stdin.toString("utf8").replace(/\\n/g, " ") + "\\n");
    process.exit(1);
  }
  const env = { ...process.env, HOME: process.env.FAKE_SSH_REMOTE_HOME || process.env.HOME };
  if (process.env.FAKE_SSH_REMOTE_PATH) env.PATH = process.env.FAKE_SSH_REMOTE_PATH;
  const r = spawnSync("/bin/sh", ["-c", remoteCmd], {
    input: stdin,
    encoding: "utf8",
    env,
  });
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  process.exit(r.status ?? 1);
}
if (remoteCmd.includes("trantor up")) {
  process.stdout.write(JSON.stringify({ ok: true, seat: "codex-12" }) + "\\n");
  process.exit(0);
}
if (remoteCmd.includes("trantor swap")) {
  process.stdout.write(JSON.stringify({ ok: true, action: "swap", seat: "glm-5", to: "qwen-2", moved: [7] }) + "\\n");
  process.exit(0);
}
process.stderr.write("unexpected fake ssh command\\n");
process.exit(2);
`;
  writeFileSync(join(binDir, "ssh"), script, { mode: 0o755 });
}

function readSshCalls(logFile) {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function assertNoSensitiveLeak(texts, contextLabel) {
  const combined = texts.join("\n").toLowerCase();
  for (const token of sensitiveTokens) {
    assert.ok(!combined.includes(token.toLowerCase()), `${contextLabel} must not contain deny-list entry`);
  }
}

async function captureConsole(fn) {
  const stdoutLines = [];
  const stderrLines = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...parts) => stdoutLines.push(parts.join(" "));
  console.error = (...parts) => stderrLines.push(parts.join(" "));
  try {
    const value = await fn();
    return { value, stdoutLines, stderrLines };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function makeFixture(name) {
  const base = mkdtempSync(join(work, `${name}-`));
  const localHome = join(base, "local-home");
  const remoteHome = join(base, "remote-home");
  const fakeBin = join(base, "bin");
  const sshLog = join(base, "ssh-calls.jsonl");
  mkdirSync(join(localHome, ".agent-bus"), { recursive: true });
  mkdirSync(remoteHome, { recursive: true });
  createFakeSsh(fakeBin);
  const env = {
    ...process.env,
    HOME: localHome,
    AGENT_BUS_DIR: join(localHome, ".agent-bus"),
    PATH: `${fakeBin}:${process.env.PATH}`,
    FAKE_SSH_REMOTE_HOME: remoteHome,
    FAKE_SSH_LOG: sshLog,
  };
  delete env.TRANTOR_LEAK_DENY;
  delete env.FAKE_SSH_MODE;
  delete env.FAKE_SSH_REMOTE_PATH;
  return {
    base,
    localHome,
    remoteHome,
    sshLog,
    localDeny: join(localHome, ".agent-bus", "leak-deny.txt"),
    remoteDeny: join(remoteHome, ".agent-bus", "leak-deny.txt"),
    env,
    clearLog: () => rmSync(sshLog, { force: true }),
  };
}

function upDeps(machine = "Office-Mac-Studio", ssh = "crew@office-mac") {
  return {
    signer: async () => ({ name: "operator" }),
    placements: async () => [{ label: machine, name: "Office Mac", ssh, available: true, reason: "" }],
    get: async () => ({ ok: true, json: { peers: [{ session: "codex-12:trantor", online: true, machine }] } }),
  };
}

test("upElsewhere skips sync when local ~/.agent-bus/leak-deny.txt is missing", async () => {
  const f = makeFixture("up-missing");
  const ctx = { project: "trantor", hub: "https://hub.example", home: f.localHome, env: f.env };
  const { value, stdoutLines, stderrLines } = await captureConsole(() =>
    upElsewhere(ctx, "Office-Mac-Studio", ["codex"], upDeps()));
  assert.equal(value.ok, true);
  assert.equal(existsSync(f.remoteDeny), false);
  const calls = readSshCalls(f.sshLog);
  assert.equal(calls.length, 1);
  assert.match(calls[0].argv.at(-1), /trantor up codex/);
  assert.deepEqual(stdoutLines, []);
  assert.deepEqual(stderrLines, []);
});

test("upElsewhere copies with mode 600 when missing/changed, skips when identical, and never logs content", async () => {
  const f = makeFixture("up-sync");
  writeFileSync(f.localDeny, denyV1, { mode: 0o600 });
  const ctx = { project: "trantor", hub: "https://hub.example", home: f.localHome, env: f.env };

  const first = await captureConsole(() => upElsewhere(ctx, "Office-Mac-Studio", ["codex"], upDeps()));
  assert.equal(first.value.ok, true);
  assert.equal(readFileSync(f.remoteDeny, "utf8"), denyV1);
  assert.equal(statSync(f.remoteDeny).mode & 0o777, 0o600);
  const remoteEntries = readdirSync(join(f.remoteHome, ".agent-bus"));
  assert.deepEqual(remoteEntries, ["leak-deny.txt"]);

  const firstCalls = readSshCalls(f.sshLog);
  assert.equal(firstCalls.length, 3);
  assert.equal(firstCalls[0].stdinBytes, 0);
  assert.ok(firstCalls[0].argv.includes("BatchMode=yes"));
  assert.ok(firstCalls[0].argv.includes("crew@office-mac"));
  assert.equal(firstCalls[1].stdinBytes, Buffer.byteLength(denyV1));
  assert.match(firstCalls[2].argv.at(-1), /trantor up codex/);
  assertNoSensitiveLeak([
    ...first.stdoutLines,
    ...first.stderrLines,
    JSON.stringify(first.value),
    ...firstCalls.flatMap(call => call.argv),
  ], "first upElsewhere");

  f.clearLog();
  const inoBefore = statSync(f.remoteDeny).ino;
  const second = await captureConsole(() => upElsewhere(ctx, "Office-Mac-Studio", ["codex"], upDeps()));
  assert.equal(second.value.ok, true);
  assert.equal(statSync(f.remoteDeny).ino, inoBefore);
  const secondCalls = readSshCalls(f.sshLog);
  assert.equal(secondCalls.length, 2);
  assert.equal(secondCalls[0].stdinBytes, 0);
  assert.match(secondCalls[1].argv.at(-1), /trantor up codex/);
  assert.deepEqual(second.stderrLines, []);

  f.clearLog();
  chmodSync(f.remoteDeny, 0o644);
  writeFileSync(f.localDeny, denyV2, { mode: 0o600 });
  const third = await captureConsole(() => upElsewhere(ctx, "Office-Mac-Studio", ["codex"], upDeps()));
  assert.equal(third.value.ok, true);
  assert.equal(readFileSync(f.remoteDeny, "utf8"), denyV2);
  assert.equal(statSync(f.remoteDeny).mode & 0o777, 0o600);
  const thirdCalls = readSshCalls(f.sshLog);
  assert.equal(thirdCalls.length, 3);
  assert.equal(thirdCalls[1].stdinBytes, Buffer.byteLength(denyV2));
  assertNoSensitiveLeak([
    ...third.stdoutLines,
    ...third.stderrLines,
    JSON.stringify(third.value),
    ...thirdCalls.flatMap(call => call.argv),
  ], "third upElsewhere");
});

test("swapElsewhere syncs leak-deny.txt over ssh before starting the remote replacement, then skips when identical", async () => {
  const f = makeFixture("swap-sync");
  writeFileSync(f.localDeny, denyV1, { mode: 0o600 });
  const ctx = { project: "trantor", home: f.localHome, env: f.env, seatDir: f.base };
  const config = { machineLabel: "mac", machines: { remotehost: { ssh: "crew@remotehost" } } };
  let swapped = false;
  const makeSwapDeps = () => ({
    config,
    pause: async () => {},
    registerTimeoutMs: 3000,
    now: (() => { let t = 0; return () => (t += 1000); })(),
    peer: async (_ctx, persona) => {
      if (persona === "glm-5") {
        const alive = !swapped;
        swapped = true;
        return alive ? { session: "glm-5:trantor", online: true, machine: "remotehost" } : null;
      }
      return { session: `${persona}:trantor`, online: true, machine: "remotehost" };
    },
  });

  const first = await captureConsole(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), makeSwapDeps()));
  assert.equal(first.value.ok, true);
  assert.equal(first.value.machine, "remotehost");
  assert.equal(readFileSync(f.remoteDeny, "utf8"), denyV1);
  assert.equal(statSync(f.remoteDeny).mode & 0o777, 0o600);
  const firstCalls = readSshCalls(f.sshLog);
  assert.equal(firstCalls.length, 3);
  assert.equal(firstCalls[0].stdinBytes, 0);
  assert.equal(firstCalls[1].stdinBytes, Buffer.byteLength(denyV1));
  assert.match(firstCalls[2].argv.at(-1), /trantor swap glm-5 qwen/);
  assertNoSensitiveLeak([
    ...first.stdoutLines,
    ...first.stderrLines,
    JSON.stringify(first.value),
    ...firstCalls.flatMap(call => call.argv),
  ], "swapElsewhere");

  f.clearLog();
  swapped = false;
  const second = await captureConsole(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), makeSwapDeps()));
  assert.equal(second.value.ok, true);
  const secondCalls = readSshCalls(f.sshLog);
  assert.equal(secondCalls.length, 2);
  assert.equal(secondCalls[0].stdinBytes, 0);
  assert.match(secondCalls[1].argv.at(-1), /trantor swap glm-5 qwen/);

  f.clearLog();
  rmSync(f.localDeny);
  swapped = false;
  const missing = await captureConsole(() => swapElsewhere(ctx, swapOptions(["glm-5", "qwen"]), makeSwapDeps()));
  assert.equal(missing.value.ok, true);
  const missingCalls = readSshCalls(f.sshLog);
  assert.equal(missingCalls.length, 1);
  assert.match(missingCalls[0].argv.at(-1), /trantor swap glm-5 qwen/);

  f.clearLog();
  writeFileSync(f.localDeny, denyV2, { mode: 0o600 });
  swapped = false;
  const failCtx = { ...ctx, env: { ...f.env, FAKE_SSH_MODE: "fail-write" } };
  const failSwap = await captureConsole(() => swapElsewhere(failCtx, swapOptions(["glm-5", "qwen"]), makeSwapDeps()));
  assert.equal(failSwap.value.ok, true);
  assert.equal(failSwap.stderrLines.length, 1);
  assert.match(failSwap.stderrLines[0], /^warning: could not sync ~\/\.agent-bus\/leak-deny\.txt to remotehost/);
  assertNoSensitiveLeak([...failSwap.stdoutLines, ...failSwap.stderrLines], "swapElsewhere fail-open");
});

test("syncLeakDeny handles invalid routes, empty files, and TRANTOR_LEAK_DENY without leaking content", () => {
  const f = makeFixture("edge-cases");
  const customDeny = join(f.base, "custom-deny.txt");
  writeFileSync(customDeny, "", { mode: 0o600 });
  const env = { ...f.env, TRANTOR_LEAK_DENY: customDeny };
  const ctx = { project: "trantor", home: f.localHome, env };
  const warnings = [];
  const warn = msg => warnings.push(msg);

  const badRoute = syncLeakDeny("-oProxyCommand=touch", { ctx, machine: "bad", warn });
  assert.equal(badRoute.status, "failed");
  assert.equal(readSshCalls(f.sshLog).length, 0);
  assert.equal(warnings.length, 1);

  warnings.length = 0;
  const copiedEmpty = syncLeakDeny("crew@office-mac", { ctx, machine: "Office-Mac-Studio", warn });
  assert.deepEqual(copiedEmpty, { status: "copied" });
  assert.equal(readFileSync(f.remoteDeny, "utf8"), "");
  assert.equal(statSync(f.remoteDeny).mode & 0o777, 0o600);
  const skippedEmpty = syncLeakDeny("crew@office-mac", { ctx, machine: "Office-Mac-Studio", warn });
  assert.deepEqual(skippedEmpty, { status: "skipped", reason: "identical" });
  assert.deepEqual(warnings, []);
});

test("sync failures fail open with one short warning line and never leak deny-list entries", async () => {
  for (const mode of ["fail-hash", "fail-write", "fail-write-echo"]) {
    const f = makeFixture(`fail-${mode}`);
    writeFileSync(f.localDeny, denyV1, { mode: 0o600 });
    const env = { ...f.env, FAKE_SSH_MODE: mode };
    const ctx = { project: "trantor", hub: "https://hub.example", home: f.localHome, env };
    const res = await captureConsole(() => upElsewhere(ctx, "Office-Mac-Studio", ["codex"], upDeps()));
    assert.equal(res.value.ok, true, `${mode}: seat start must fail open`);
    assert.equal(res.stderrLines.length, 1, `${mode}: expected one short warning line`);
    assert.match(res.stderrLines[0], /^warning: could not sync ~\/\.agent-bus\/leak-deny\.txt to Office-Mac-Studio/);
    assert.ok(!res.stderrLines[0].includes("\n") && res.stderrLines[0].length < 220, res.stderrLines[0]);
    assertNoSensitiveLeak([
      ...res.stdoutLines,
      ...res.stderrLines,
      JSON.stringify(res.value),
      ...readSshCalls(f.sshLog).flatMap(call => call.argv),
    ], `fail-open ${mode}`);
  }
});

test("remote hash check works with shasum and openssl fallbacks when sha256sum is absent", () => {
  const findBin = (name) => {
    const r = spawnSync("which", [name], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  for (const tool of ["shasum", "openssl"]) {
    const toolPath = findBin(tool);
    if (!toolPath) continue;
    const f = makeFixture(`fallback-${tool}`);
    const restrictedBin = join(f.base, "restricted-bin");
    mkdirSync(restrictedBin, { recursive: true });
    for (const needed of ["sh", "mkdir", "mktemp", "cat", "chmod", "mv", "rm", tool]) {
      const target = findBin(needed);
      assert.ok(target, `${needed} must exist on test host`);
      symlinkSync(target, join(restrictedBin, needed));
    }
    writeFileSync(f.localDeny, denyV1, { mode: 0o600 });
    const env = { ...f.env, FAKE_SSH_REMOTE_PATH: restrictedBin };
    const ctx = { project: "trantor", home: f.localHome, env };
    const warnings = [];
    const first = syncLeakDeny("crew@office-mac", { ctx, machine: "Office-Mac-Studio", warn: msg => warnings.push(msg) });
    assert.deepEqual(first, { status: "copied" });
    assert.equal(statSync(f.remoteDeny).mode & 0o777, 0o600);
    const second = syncLeakDeny("crew@office-mac", { ctx, machine: "Office-Mac-Studio", warn: msg => warnings.push(msg) });
    assert.deepEqual(second, { status: "skipped", reason: "identical" });
    assert.deepEqual(warnings, []);
  }
});

test("synced remote ~/.agent-bus/leak-deny.txt causes leak-guard on the remote machine to refuse a deny-listed commit", async () => {
  const f = makeFixture("drill");
  writeFileSync(f.localDeny, denyV1, { mode: 0o600 });
  const ctx = { project: "trantor", hub: "https://hub.example", home: f.localHome, env: f.env };
  const started = await captureConsole(() => upElsewhere(ctx, "Office-Mac-Studio", ["codex"], upDeps()));
  assert.equal(started.value.ok, true);

  const repo = join(f.base, "remote-repo");
  mkdirSync(repo, { recursive: true });
  for (const rel of ["bin/leak-guard.mjs", "lib/scrub.mjs"]) {
    mkdirSync(join(repo, rel, ".."), { recursive: true });
    cpSync(join(root, rel), join(repo, rel));
  }
  mkdirSync(join(repo, "configs"), { recursive: true });
  writeFileSync(join(repo, "configs/leak-guard.json"), JSON.stringify({ homeNames: ["alice"], emails: [], files: {} }));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(repo, "notes.txt"), `mentions ${wordA}\n`);

  const remoteEnv = {
    ...process.env,
    HOME: f.remoteHome,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  delete remoteEnv.TRANTOR_LEAK_DENY;
  const git = (...args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: remoteEnv });
  assert.equal(git("init", "-q").status, 0);
  assert.equal(git("add", "-A").status, 0);

  const refused = spawnSync(process.execPath, ["bin/leak-guard.mjs", "--staged"], { cwd: repo, env: remoteEnv, encoding: "utf8" });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /notes\.txt:1: \[private-deny\]/);
  assert.ok(!refused.stderr.includes(wordA));
  assert.equal(existsSync(join(repo, "leak-deny.txt")), false);

  writeFileSync(join(repo, "notes.txt"), "clean synthetic text\n");
  assert.equal(git("add", "notes.txt").status, 0);
  const clean = spawnSync(process.execPath, ["bin/leak-guard.mjs", "--staged"], { cwd: repo, env: remoteEnv, encoding: "utf8" });
  assert.equal(clean.status, 0, clean.stderr);
  assert.match(clean.stdout, /3 private deny-list entries/);
});
