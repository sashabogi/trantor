import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appleScriptEscape, appleScriptFor, shellLine } from "../../bin/term-run.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "bin", "term-run.mjs");

test("shellLine joins arguments back into a shell line", () => {
  assert.equal(shellLine(["echo", "hi", "there"]), "echo hi there");
});

test("appleScriptEscape keeps spaces and $ and escapes backslashes and double quotes", () => {
  const line = "echo 'a b' \"c\" $HOME \\n";
  const escaped = appleScriptEscape(line);
  assert.match(escaped, /a b/);
  assert.match(escaped, /\$HOME/);
  assert.match(escaped, /\\\\n/);
  assert.equal(escaped, JSON.stringify(line));
});

test("appleScriptFor embeds the command, the exit-file and the $? probe", () => {
  const script = appleScriptFor("echo 'a b' \"c\" $HOME", "/tmp/x/exit");
  assert.match(script, /do script \(/);
  assert.match(script, /; printf %s \$\? > /);
  assert.match(script, /\/tmp\/x\/exit/);
  assert.match(script, /read \(POSIX file /);
  assert.match(script, /return theCode/);
});

test("non-macOS prints one line and exits 2", () => {
  if (process.platform === "darwin") return;
  const result = spawnSync(process.execPath, [SCRIPT, "--", "echo", "hi"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /macOS-only/);
});

// Fakes a darwin host so main() walks the osascript branch, then a fake `osascript` on PATH decides
// the outcome: its process exit code must pass straight through to the caller.
function runOnFakeMac(fakeBody, args) {
  const dir = mkdtempSync(join(tmpdir(), "term-run-mac-"));
  writeFileSync(join(dir, "osascript"), fakeBody);
  chmodSync(join(dir, "osascript"), 0o755);
  const child = join(dir, "child.mjs");
  writeFileSync(child, `Object.defineProperty(process, "platform", { value: "darwin" });\nconst { main } = await import(${JSON.stringify(SCRIPT)});\nprocess.exit(main());\n`);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  return spawnSync(process.execPath, [child, ...args], { encoding: "utf8", env });
}

test("a fake osascript exit code passes through", () => {
  const result = runOnFakeMac("#!/bin/sh\necho nope\nexit 7\n", ["--", "echo", "hi"]);
  assert.equal(result.status, 7, result.stderr);
});

test("happy path prints and exits the fake osascript-reported code", () => {
  const result = runOnFakeMac("#!/bin/sh\necho 5\n", ["--", "echo", "hi"]);
  assert.equal(result.status, 5, result.stderr);
  assert.equal(result.stdout.trim(), "5");
});
