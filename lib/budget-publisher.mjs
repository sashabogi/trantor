import { spawn } from "node:child_process";

export const WORKING_BUDGET_INTERVAL_MS = 10 * 60_000;
export const IDLE_BUDGET_INTERVAL_MS = 30 * 60_000;
export const BUDGET_PROBE_TIMEOUT_MS = 120_000;

export function machineHasWorkingSeat({ peers = [], machine, now = Date.now(), onlineMs = 5 * 60_000 } = {}) {
  const host = String(machine || "").toLowerCase();
  return peers.some(peer => peer?.online !== false
    && Number(peer?.lastSeen || now) >= now - onlineMs
    && String(peer?.machine || "").toLowerCase() === host
    && peer?.phase === "working");
}

export function createBudgetPublisher({
  probe,
  publish,
  hasWorkingSeat,
  now = Date.now,
  workingIntervalMs = WORKING_BUDGET_INTERVAL_MS,
  idleIntervalMs = IDLE_BUDGET_INTERVAL_MS,
  log = () => {},
} = {}) {
  let running = false;
  let nextAt = 0;
  let failed = false;
  return async () => {
    const started = now();
    if (running || started < nextAt) return false;
    running = true;
    let working = false;
    try {
      working = await hasWorkingSeat();
    } catch {}
    nextAt = started + (working ? workingIntervalMs : idleIntervalMs);
    try {
      const snapshot = await probe();
      await publish(snapshot);
      if (failed) log("budget publisher recovered");
      failed = false;
      return true;
    } catch (error) {
      if (!failed) log(`budget publisher: ${error.message}`);
      failed = true;
      return false;
    } finally {
      running = false;
    }
  };
}

export function probeBudgetSnapshot({ script, timeoutMs = BUDGET_PROBE_TIMEOUT_MS, env = process.env, launch = spawn } = {}) {
  return new Promise((resolve, reject) => {
    const child = launch(process.execPath, [script, "--json", "--no-push"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let killTimer = null;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (error) reject(error);
      else resolve(value);
    };
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", error => finish(error));
    child.on("close", code => {
      if (timedOut) return finish(new Error(`budget probe timed out after ${timeoutMs}ms`));
      if (code !== 0) return finish(new Error(String(stderr || stdout || `budget probe exited ${code}`).trim().slice(0, 1000)));
      try {
        const report = JSON.parse(stdout);
        resolveBudgetReport(report, finish);
      } catch (error) {
        finish(new Error(`budget probe returned invalid JSON: ${error.message}`));
      }
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();
  });
}

function resolveBudgetReport(report, finish) {
  if (!Array.isArray(report?.balances)) return finish(new Error("budget probe returned no balances array"));
  finish(null, report.balances);
}
