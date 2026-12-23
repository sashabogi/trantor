import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crewArgv, projectStartArgv } from "../../lib/relay-crew.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const output = join(ROOT, ".agent-bus-out");
mkdirSync(output, { recursive: true });
const dir = mkdtempSync(join(output, "cli-writer-args-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const project = "writer-args";
const repo = join(dir, project);
const bus = join(dir, "bus");
const home = join(dir, "home");
const seat = join(bus, "worktrees", project, "worker");
const second = join(bus, "worktrees", project, "second");
const pkg = join(dir, "pkg");
const cli = join(pkg, "bin", "cli.mjs");
mkdirSync(repo, { recursive: true });
mkdirSync(home, { recursive: true });
mkdirSync(join(pkg, "bin"), { recursive: true });
copyFileSync(join(ROOT, "bin", "cli.mjs"), cli);
writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "writer-args-fixture", version: "0.0.0" }));
for (const name of ["integrate", "crew", "helper"]) {
  writeFileSync(join(pkg, "bin", `${name}.mjs`), `console.error(${JSON.stringify(`${name} writer body ran`)}); process.exit(97);\n`);
}

const env = {
  ...process.env,
  HOME: home,
  AGENT_BUS_DIR: bus,
  RELAY_DATA_DIR: bus,
  RELAY_PROJECT: project,
  RELAY_URL: "http://127.0.0.1:9",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.test",
};
const git = (cwd, args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const runWith = (executable, args) => {
  const result = spawnSync(process.execPath, [executable, ...args], { cwd: repo, env, encoding: "utf8", timeout: 10000 });
  return { code: result.status, text: `${result.stdout}${result.stderr}` };
};
const run = (...args) => runWith(cli, args);

git(repo, ["init", "-qb", "main"]);
writeFileSync(join(repo, "tracked.txt"), "base\n");
writeFileSync(join(repo, "package.json"), JSON.stringify({ name: project, private: true }));
git(repo, ["add", "tracked.txt", "package.json"]);
git(repo, ["commit", "-qm", "base"]);
git(repo, ["worktree", "add", "-qb", "seat/worker", seat]);
git(repo, ["worktree", "add", "-qb", "seat/second", second]);
writeFileSync(join(seat, "tracked.txt"), "dirty\n");
writeFileSync(join(seat, "untracked.txt"), "dirty\n");

function snapshot() {
  const paths = git(repo, ["worktree", "list", "--porcelain"]).split("\n")
    .filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
  return Object.fromEntries([...new Set(paths)].sort().map(path => [path, {
    head: git(path, ["rev-parse", "HEAD"]),
    status: git(path, ["status", "--porcelain=v1", "--untracked-files=all"]),
  }]));
}

test("integrate --help prints usage without changing HEAD or any worktree", () => {
  const before = snapshot();
  assert.match(before[seat].status, /tracked\.txt/);
  assert.match(before[seat].status, /untracked\.txt/);
  const result = runWith(join(ROOT, "bin", "cli.mjs"), ["integrate", "--help"]);
  assert.equal(result.code, 0, result.text);
  assert.match(result.text, /usage: trantor integrate/);
  assert.doesNotMatch(result.text, /writer body ran/);
  assert.deepEqual(snapshot(), before);
});

test("helper passes child flags through after the option separator", () => {
  const result = run("helper", "run", "--", "node", "--help");
  assert.equal(result.code, 97, result.text);
  assert.match(result.text, /helper writer body ran/);
});

const writers = [
  "setup", "doctor", "canary", "sim", "connect", "config", "profile", "provider", "relay", "secrets", "keys",
  "machine", "memory", "advise", "dispatch", "up", "open", "herdr", "autonomy", "agent-settings", "adopt",
  "integrate", "review", "harvest", "sync", "carry", "release", "down", "swap", "prune", "restore", "hub", "project",
  "gate", "backfill", "sweep", "reconcile", "init-hooks", "new", "recost", "handoff", "takeover", "drill",
  "summarize", "policy", "proposals", "telemetry", "orchestrate", "app", "patrol", "disk", "retire", "identity",
  "invite", "pair", "enroll", "duty", "state", "helper", "seats", "seat-record", "balances",
  "term-run",
];

for (const writer of writers) {
  test(`${writer}: -h and --help are usage-only`, () => {
    for (const flag of ["-h", "--help"]) {
      const result = run(writer, flag);
      assert.equal(result.code, 0, `${writer} ${flag}: ${result.text}`);
      assert.match(result.text, new RegExp(`usage: trantor ${writer}\\b`), result.text);
      assert.doesNotMatch(result.text, /writer body ran/);
    }
  });

  test(`${writer}: unknown-flag policy stays narrow`, () => {
    const result = run(writer, "--definitely-unknown");
    if (["integrate", "release", "carry"].includes(writer)) {
      assert.notEqual(result.code, 0, result.text);
      assert.match(result.text, /unknown flag '--definitely-unknown'/, result.text);
      assert.match(result.text, new RegExp(`usage: trantor ${writer}\\b`), result.text);
      assert.doesNotMatch(result.text, /writer body ran/);
    } else {
      assert.doesNotMatch(result.text, new RegExp(`trantor ${writer}: unknown flag`), result.text);
    }
  });
}

function rustFiles(path) {
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
    const child = join(path, entry.name);
    return entry.isDirectory() ? rustFiles(child) : entry.name.endsWith(".rs") ? [child] : [];
  });
}

function desktopArgv() {
  const calls = [];
  for (const file of rustFiles(join(ROOT, "desktop", "src-tauri", "src"))) {
    const source = readFileSync(file, "utf8");
    const arrays = /\[\s*("[a-z][a-z-]*"(?:\s*\|\s*"[a-z][a-z-]*")*)((?:.|\n)*?)\]/g;
    for (const match of source.matchAll(arrays)) {
      const commands = [...match[1].matchAll(/"([^"]+)"/g)].map(token => token[1]).filter(command => writers.includes(command) && command !== "release");
      for (const command of commands) {
        const rest = [...match[2].matchAll(/"((?:\\.|[^"\\])*)"/g)].map(token => JSON.parse(`"${token[1]}"`));
        calls.push([command, ...rest]);
      }
    }
  }
  return [...new Map(calls.map(args => [JSON.stringify(args), args])).values()];
}

test("argv used by the relay and desktop never hits the central unknown-flag refusal", () => {
  const relay = [
    crewArgv({ action: "up", seats: ["kimi"] }),
    crewArgv({ action: "down", seats: ["kimi"] }),
    crewArgv({ action: "swap", from: "kimi", to: "codex" }),
    projectStartArgv({ project: "demo", machine: "Office-Mac", permissions: "ask", existing: true }, dir).args,
    projectStartArgv({ project: "demo", machine: "Office-Mac", permissions: "ask", source: "https://example.test/repo.git", adopt: true }, dir).args,
  ];
  const calls = [...relay, ...desktopArgv()];
  assert.ok(calls.some(args => JSON.stringify(args) === JSON.stringify(["open", "--permissions", "ask"])), "relay open argv collected");
  assert.ok(calls.some(args => args[0] === "swap" && args.includes("--machine")), "desktop swap --machine argv collected");
  assert.ok(calls.length >= 20, `expected a broad caller sample, got ${calls.length}`);
  for (const args of calls) {
    const result = run(...args);
    assert.doesNotMatch(result.text, /trantor [a-z-]+: unknown flag/, `${JSON.stringify(args)}: ${result.text}`);
  }
});
