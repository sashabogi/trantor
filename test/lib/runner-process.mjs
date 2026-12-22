import { spawn } from "node:child_process";

const runners = new Set();
let hooksInstalled = false;

function killGroup(runner) {
  if (!runner?.pid) return;
  try { process.kill(-runner.pid, "SIGKILL"); }
  catch {
    try { runner.kill("SIGKILL"); } catch {}
  }
}

function cleanup() {
  for (const runner of runners) killGroup(runner);
  runners.clear();
}

function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.once("exit", cleanup);
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      cleanup();
      process.exit({ SIGHUP: 129, SIGINT: 130, SIGTERM: 143 }[signal]);
    });
  }
}

export function spawnRunner(args, options = {}) {
  installHooks();
  const monitor = new URL("./runner-parent.mjs", import.meta.url);
  monitor.searchParams.set("parent", String(process.pid));
  const runner = spawn(process.execPath, ["--import", monitor.href, ...args], { ...options, detached: true });
  runners.add(runner);
  runner.once("close", () => runners.delete(runner));
  runner.once("error", () => runners.delete(runner));
  return runner;
}

export async function killRunner(runner) {
  runners.delete(runner);
  if (!runner?.pid || runner.exitCode !== null || runner.signalCode !== null) return;
  const closed = new Promise((resolve) => runner.once("close", resolve));
  killGroup(runner);
  await closed;
}
