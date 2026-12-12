#!/usr/bin/env node
// trantor term-run — run a command in Terminal.app (which holds the Accessibility and Screen Recording
// grants), wait for it, print its output, and always close the Terminal window it opened. Port of the
// operator's ~/.agent-bus/bin/term-run: a temp .command file is opened with `open -g -a Terminal`,
// output is captured to a file, the exit code lands in a done file, and the window is closed by tty.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const USAGE = "usage: trantor term-run [--timeout N] -- <command...>";
const DEFAULT_TIMEOUT = 900;
const TIMEOUT_CLOSE = 'tell application "Terminal" to close (every window whose name contains "run.command" and busy of selected tab is false)';

// Single-quote each argument so spaces, double quotes and $ survive verbatim into the .command line.
export function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

// The .command file Terminal runs: capture its own tty, cd to the caller's cwd, run the command with
// stdout+stderr into the out file, record $? into the done file, then self-close the window by tty.
export function buildCommandFile({ command, cwd, out, done }) {
  const argv = command.map(shellQuote).join(" ");
  return [
    "#!/bin/zsh",
    "T=$(tty)",
    `cd ${shellQuote(cwd)}`,
    `{ ${argv} ; } > ${shellQuote(out)} 2>&1`,
    `echo $? > ${shellQuote(done)}`,
    'nohup sh -c "sleep 1; osascript -e \'tell application \\"Terminal\\" to close (every window whose tty of selected tab is \\"$T\\")\'" >/dev/null 2>&1 &',
    "exit 0",
    "",
  ].join("\n");
}

function printOutput(out) {
  if (existsSync(out)) process.stdout.write(readFileSync(out, "utf8"));
}

export async function main(args = process.argv.slice(2), env = process.env) {
  let timeout = DEFAULT_TIMEOUT;
  let rest = [...args];
  if (rest[0] === "--timeout") {
    if (rest.length < 2) { console.error(USAGE); return 64; }
    timeout = Number(rest[1]);
    rest = rest.slice(2);
  }
  if (rest[0] === "--") rest = rest.slice(1);
  if (!rest.length || !Number.isFinite(timeout) || timeout < 0) { console.error(USAGE); return 64; }
  if (process.platform !== "darwin") {
    console.error("trantor term-run is macOS-only: it runs a command in a Terminal.app window");
    return 2;
  }
  let dir;
  try { dir = mkdtempSync(join(tmpdir(), "term-run.")); }
  catch { return 70; }
  const cmdfile = join(dir, "run.command");
  const out = join(dir, "out.log");
  const done = join(dir, "done");
  try {
    writeFileSync(cmdfile, buildCommandFile({ command: rest, cwd: process.cwd(), out, done }));
    chmodSync(cmdfile, 0o755);
    const opened = spawnSync("open", ["-g", "-a", "Terminal", cmdfile], { env });
    if (opened.error) { console.error(`trantor term-run: ${opened.error.message}`); return 1; }
    const deadline = Date.now() + timeout * 1000;
    for (;;) {
      if (existsSync(done)) {
        const code = Number(readFileSync(done, "utf8").trim()) || 0;
        printOutput(out);
        return code;
      }
      if (Date.now() >= deadline) {
        spawnSync("osascript", ["-e", TIMEOUT_CLOSE], { env, stdio: "ignore" });
        printOutput(out);
        return 124;
      }
      await new Promise(resolve => setTimeout(resolve, 1000));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().then(code => { process.exitCode = code; })
    .catch(error => { console.error(`trantor term-run: ${error.message}`); process.exitCode = 1; });
}
