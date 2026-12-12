#!/usr/bin/env node
// trantor term-run — run a shell line in ONE reused Terminal.app window and report its exit code.
// Commands that need Terminal's macOS permissions (osascript, screencapture, cliclick) used to run
// through throwaway .command files that each left a window open; this lands them in a single reused
// window, waits for completion, and prints the exit code so the caller never hand-writes Terminal scripts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const USAGE = "usage: trantor term-run -- <command...>";

export function shellLine(args) {
  return args.join(" ");
}

// JSON.stringify yields a double-quoted string with backslash and quote escaping identical to an
// AppleScript string literal, and leaves `$` untouched — so the shell (not AppleScript) expands it.
export function appleScriptEscape(line) {
  return JSON.stringify(line);
}

// Builds the AppleScript that runs `line` in the reused window and waits for its exit code, which the
// shell writes to `exitFile` as the bare `$?`; the script returns that code for osascript to print.
export function appleScriptFor(line, exitFile) {
  const cmd = appleScriptEscape(line);
  const file = appleScriptEscape(exitFile);
  return [
    'tell application "Terminal"',
    "  activate",
    '  if (count of windows) is 0 then do script ""',
    "  set w to window 1",
    `  do script (${cmd} & "; printf %s $? > ${file}") in w`,
    "end tell",
    'set theCode to ""',
    "repeat 6000 times",
    "  delay 0.1",
    "  try",
    `    set theCode to (read (POSIX file ${file}))`,
    "    exit repeat",
    "  on error",
    "  end try",
    "end repeat",
    'if theCode is "" then error "term-run: timed out waiting for the command"',
    "return theCode",
  ].join("\n");
}

export function main(args = process.argv.slice(2), env = process.env) {
  const sep = args.indexOf("--");
  const rest = sep >= 0 ? args.slice(sep + 1) : [];
  if (!rest.length) { console.error(USAGE); return 1; }
  if (process.platform !== "darwin") {
    console.error("trantor term-run is macOS-only: it runs a shell line in a reused Terminal.app window");
    return 2;
  }
  const dir = mkdtempSync(join(tmpdir(), "trantor-term-run-"));
  const exitFile = join(dir, "exit");
  const script = appleScriptFor(shellLine(rest), exitFile);
  try {
    const result = spawnSync("osascript", ["-e", script], { env, encoding: "utf8" });
    if (result.error) { console.error(`trantor term-run: ${result.error.message}`); return 1; }
    if (result.status !== 0) return result.status;
    const code = (result.stdout || "").trim();
    console.log(code || "0");
    return Number(code) || 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try { process.exitCode = main(); }
  catch (error) { console.error(`trantor term-run: ${error.message}`); process.exitCode = 1; }
}
