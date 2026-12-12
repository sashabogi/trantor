import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCommandFile, shellQuote } from "../../bin/term-run.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = join(ROOT, "bin", "term-run.mjs");

test("shellQuote round-trips spaces, double quotes and $ through sh", () => {
  const args = ["a b", 'a"b', "a$b", "a'b"];
  const line = args.map(shellQuote).join(" ");
  const result = spawnSync("sh", ["-c", `printf '%s\\n' ${line}`], { encoding: "utf8" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "a b\na\"b\na$b\na'b\n");
});

test("buildCommandFile quotes the command args and the out/done paths", () => {
  const body = buildCommandFile({ command: ["echo", "a b", 'a"b', "$HOME"], cwd: "/tmp/my dir", out: "/tmp/o.log", done: "/tmp/d" });
  assert.match(body, /^#!\/bin\/zsh/);
  assert.match(body, /cd '\/tmp\/my dir'/);
  assert.match(body, /\{ 'echo' 'a b' 'a"b' '\$HOME' ; \} > '\/tmp\/o\.log' 2>&1/);
  assert.match(body, /echo \$\? > '\/tmp\/d'/);
  assert.match(body, /T=\$\(tty\)/);
});

test("non-macOS prints one line and exits 2", () => {
  if (process.platform === "darwin") return;
  const result = spawnSync(process.execPath, [SCRIPT, "--", "echo", "hi"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /macOS-only/);
});

test("usage error (no command) exits 64", () => {
  if (process.platform === "darwin") return;
  const result = spawnSync(process.execPath, [SCRIPT, "--"], { encoding: "utf8" });
  assert.equal(result.status, 64);
  assert.match(result.stderr, /usage: trantor term-run/);
});

// Runs term-run as a child that pretends to be macOS so the `open`/`osascript` branch is exercised.
// `openBody` is the fake `open` script (receives `-g -a Terminal <cmdfile>` as argv).
function runOnFakeMac(openBody, args) {
  const dir = mkdtempSync(join(tmpdir(), "term-run-mac-"));
  writeFileSync(join(dir, "open"), `#!/bin/sh\n${openBody}\n`);
  chmodSync(join(dir, "open"), 0o755);
  writeFileSync(join(dir, "osascript"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "osascript"), 0o755);
  const child = join(dir, "child.mjs");
  writeFileSync(child, `Object.defineProperty(process, "platform", { value: "darwin" });\nconst { main } = await import(${JSON.stringify(SCRIPT)});\nprocess.exit(await main());\n`);
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}` };
  return spawnSync(process.execPath, [child, ...args], { encoding: "utf8", env, timeout: 15000 });
}

test("exit-code passthrough: done file's code and captured output pass through", () => {
  const open = [
    'for a in "$@"; do last="$a"; done',
    'dir=$(dirname "$last")',
    'printf 7 > "$dir/done"',
    'printf "simulated output\\n" > "$dir/out.log"',
  ].join("\n");
  const result = runOnFakeMac(open, ["--", "screencapture", "-x", "shot.png"]);
  assert.equal(result.status, 7, result.stderr);
  assert.match(result.stdout, /simulated output/);
});

test("timeout exits 124 after the --timeout N window", () => {
  const open = "exit 0";
  const result = runOnFakeMac(open, ["--timeout", "1", "--", "sleep", "999"]);
  assert.equal(result.status, 124, result.stderr);
});
