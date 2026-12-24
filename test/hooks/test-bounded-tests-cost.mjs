// #17866: this reminder ran node on every Bash call. On a busy Mac node missed the limit, and Claude Code then
// refuses the call. The registered command runs here the way Claude Code runs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const hook = JSON.parse(readFileSync("hooks/hooks.json", "utf8")).hooks.PreToolUse
  .flatMap(group => group.hooks).find(entry => entry.command.includes("bounded-tests.mjs"));

function shell(t, node) {
  const dir = mkdtempSync(join(tmpdir(), "bounded-cost-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  if (node) writeFileSync(join(dir, "bin/node"), `#!/bin/sh\ntouch "${dir}/started"\n${node}\n`, { mode: 0o755 });
  const run = (command, sh = "sh") => {
    const started = Date.now();
    const result = spawnSync(sh, ["-c", hook.command], { encoding: "utf8", timeout: hook.timeout * 1000,
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }),
      env: { PATH: `${join(dir, "bin")}:${process.env.PATH}`, HOME: dir, CLAUDE_PLUGIN_ROOT: resolve(".") } });
    return { ...result, ms: Date.now() - started };
  };
  return { run, nodeStarted: () => existsSync(join(dir, "started")) };
}

test("a command that names no test runner starts no node", t => {
  const { run, nodeStarted } = shell(t, "exit 0");
  for (const command of ["git status", "echo \"a 'b' $HOME\" && ls\ncat <<X\nx\nX"]) {
    const { status, stdout } = run(command);
    assert.deepEqual([status, stdout], [0, ""]);
  }
  assert.equal(nodeStarted(), false);
});

test("a reminder that can't be judged in time lets the command through before the limit", t => {
  const { run, nodeStarted } = shell(t, "exec sleep 60");
  const { status, stdout, error, ms } = run("npx vitest run");
  assert.equal(error, undefined, "Claude Code would have refused the command");
  assert.deepEqual([status, stdout, nodeStarted()], [0, "", true]);
  assert.ok(ms < hook.timeout * 500, `${ms} ms of ${hook.timeout} s`);
});

test("a broken node lets the command through too", t => {
  assert.equal(shell(t, "exit 2").run("npx vitest run").status, 0);
});

test("a test runner without bounds is still named, whatever is in the command", t => {
  const { run } = shell(t);
  for (const sh of ["sh", "bash"]) {
    const { status, stdout } = run("cd 'my app' && echo \"100% \\\\n $X\"\nnpx vitest run", sh);
    assert.equal(status, 0);
    assert.match(JSON.parse(stdout).hookSpecificOutput.additionalContext, /vitest starts with no worker limit/);
  }
  assert.equal(run("npx vitest run --maxWorkers=2").stdout, "{}");
});
