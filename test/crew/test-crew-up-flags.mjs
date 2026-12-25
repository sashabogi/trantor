// #16314: `trantor up codex --dry-run` read the flag as a seat name, skipped it, and launched codex
// for real. An unknown flag is refused before anything launches; --dry-run prints the launch and
// starts nothing. Every launcher here is a stub that records its call, so no seat can ever start.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const root = fileURLToPath(new URL("../..", import.meta.url));
const USAGE = /^usage: trantor up \[--task K\].*<agent…>$/m;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "trantor-up-flags-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "launch.log");
  const cli = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  cli("codex", "echo 'codex-cli 0.177.3'");
  cli("claude", "echo '2.1.300 (Claude Code)'");
  cli("opencode", "echo '1.19.6 (CLI)'");
  cli("python3", "echo '{}'");
  for (const name of ["tmux", "herdr", "osascript", "ssh"]) cli(name, `echo "${name} $*" >> "${log}"\ncase "$1" in has-session) exit 1;; esac\nexit 0`);
  const env = {
    HOME: dir, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, RELAY_PROJECT: "up-flags",
    CREW_HUB: "http://127.0.0.1:1", RELAY_URL: "http://127.0.0.1:1", AGENT_BUS_DIR: join(dir, ".agent-bus"),
    TRANTOR_NO_KEYCHAIN: "1", CREW_NO_PROC_KILL: "1", CREW_MUX: "tmux",
    // The full run keeps its temporary folders inside a checkout, which would answer for this folder.
    GIT_CEILING_DIRECTORIES: realpathSync(dirname(dir)),
  };
  const spawn = (script, args) => spawnSync(process.execPath, [join(root, script), ...args], { env, cwd: dir, encoding: "utf8", timeout: 120000 });
  const state = join(dir, ".agent-bus");
  return {
    dir,
    run: (...args) => spawn("bin/crew.mjs", ["up", ...args]),
    viaCli: (...args) => spawn("bin/cli.mjs", ["up", ...args]),
    // has-session is the one read-only probe a dry run still makes; every other call launches or changes something.
    launched: () => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(line => line && !line.startsWith("tmux has-session ")).join("\n") : "",
    untouched: () => !existsSync(join(state, "crew-windows.txt")) && !existsSync(join(state, "personas")),
    close: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function refused(result, flag, launched) {
  assert.equal(launched, "", `a launcher was called:\n${launched}`);
  assert.notEqual(result.status, 0, `exit ${result.status}\n${result.stdout}${result.stderr}`);
  assert.equal(result.stdout, "", "a refusal prints nothing on stdout");
  assert.equal(result.stderr.trim().split("\n").length, 2, `one message line + the usage line:\n${result.stderr}`);
  assert.match(result.stderr, new RegExp(`^trantor up: unknown flag '${flag}'$`, "m"));
  assert.match(result.stderr, USAGE);
}

test("up refuses an unknown flag before anything launches", () => {
  const f = fixture();
  try {
    for (const [args, flag] of [[["codex", "--bogus"], "--bogus"], [["codex", "--dryrun", "glm"], "--dryrun"], [["--bogus"], "--bogus"], [["codex", "-x"], "-x"]]) {
      refused(f.run(...args), flag, f.launched());
      assert.ok(f.untouched(), `${args.join(" ")} changed seat state`);
    }
    refused(f.viaCli("codex", "--bogus"), "--bogus", f.launched());
  } finally { f.close(); }
});

test("up --json reports an unknown flag as one JSON line and changes nothing", () => {
  const f = fixture();
  try {
    const result = f.run("codex", "--bogus", "--json");
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const row = JSON.parse(result.stdout);
    assert.equal(row.ok, false);
    assert.equal(row.action, "up");
    assert.equal(row.seat, "codex");
    assert.match(row.reason, /^trantor up: unknown flag '--bogus'\nusage: trantor up /);
    assert.equal(f.launched(), "");
    assert.ok(f.untouched());
  } finally { f.close(); }
});

test("a value flag followed by another flag is refused instead of swallowing it", () => {
  const f = fixture();
  try {
    for (const [args, flag] of [[["--task", "--bogus", "codex"], "--task"], [["codex", "--difficulty", "--dry-run"], "--difficulty"], [["codex", "--diff", "-x"], "--diff"]]) {
      const result = f.run(...args);
      assert.notEqual(result.status, 0, `${args.join(" ")}: exit ${result.status}`);
      assert.match(result.stderr, new RegExp(`^trantor up: ${flag} requires a (task|difficulty|persona name)$`, "m"));
      assert.match(result.stderr, USAGE);
      assert.equal(f.launched(), "", `${args.join(" ")} reached a launcher`);
    }
  } finally { f.close(); }
});

test("up --dry-run prints what it would start and starts nothing", () => {
  const f = fixture();
  try {
    const result = f.run("codex", "claude", "--dry-run");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /^\[dry\] tmux new-session -d -s 'trantor:up-flags' -n crew/m);
    assert.match(result.stdout, /^\[dry\] tmux send-keys -t 'trantor:up-flags' 'cd .*crew-runner\.mjs codex .* Enter$/m);
    assert.match(result.stdout, /^\[dry\] tmux split-window -t 'trantor:up-flags' 'cd .*crew-runner\.mjs claude /m);
    assert.match(result.stdout, /— dry run: no bus verify —/);
    assert.equal(f.launched(), "", `a dry run reached a launcher:\n${f.launched()}`);
    assert.ok(f.untouched(), "a dry run changed seat state");
  } finally { f.close(); }
});

test("the documented flags still parse; --await-contract reaches the runner command", () => {
  const f = fixture();
  try {
    const result = f.run("--task", "review", "--difficulty", "hard", "--as", "codex-7", "--await-contract", "--dry-run", "--json", "codex");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, action: "up", seat: "codex-7", moved: [] });
    assert.match(result.stderr, /\[dry\] tmux send-keys -t 'trantor:up-flags' 'cd .*crew-runner\.mjs codex-7 .* --await-contract' Enter/);
    assert.equal(f.launched(), "");
  } finally { f.close(); }
});

test("an unknown flag or --dry-run never reaches a remote machine", () => {
  const f = fixture();
  try {
    const unknown = f.run("--machine", "otherbox", "codex", "--bogus");
    assert.match(unknown.stderr, /^trantor up: unknown flag '--bogus'$/m);
    const dry = f.run("--machine", "otherbox", "codex", "--dry-run");
    assert.equal(dry.status, 1, dry.stdout + dry.stderr);
    assert.match(dry.stderr, /dry-run does not launch seats/);
    assert.equal(f.launched(), "", `ssh was called:\n${f.launched()}`);
  } finally { f.close(); }
});

test("up in a folder without a git commit says in one line how to make it a project", () => {
  const f = fixture();
  const git = (...args) => spawnSync("git", ["-C", f.dir, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8", timeout: 20000 });
  const hints = () => {
    const result = f.run("codex", "--dry-run");
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return result.stdout.split("\n").filter(line => line.includes("no git commit"));
  };
  try {
    const [line, ...more] = hints();
    assert.equal(more.length, 0);
    assert.match(line, /seats get no branch here\. .*git init && git add \. && git commit -m start/);
    assert.ok(!existsSync(join(f.dir, ".git")), "up never runs git init itself");
    assert.equal(git("init", "-q").status, 0);
    assert.equal(hints().length, 1, "a repo without a commit gives a seat no worktree either");
    assert.equal(git("commit", "-q", "--allow-empty", "-m", "start").status, 0);
    assert.deepEqual(hints(), []);
  } finally { f.close(); }
});
