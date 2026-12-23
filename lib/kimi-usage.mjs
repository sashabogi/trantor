// #17895: Kimi's plan usage, asked from Kimi Code's own local server. Kimi renews its 15 minute login
// there itself, under its own lock, so Trantor reads no token and never races that renewal.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asNumber, asRecord, asString } from "./decode.mjs";

const START_MS = 20_000, ANSWER_MS = 10_000, STOP_MS = 3_000;
const LIMITS = [["limit5h", "5h"], ["limit7d", "7-day"], ["monthCode", "month"], ["monthTotal", "month, whole plan"]];

export const kimiProgram = home => join(home, ".kimi-code", "bin", process.platform === "win32" ? "kimi.exe" : "kimi");

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer().once("error", reject);
  probe.listen(0, "127.0.0.1", () => { const { port } = probe.address(); probe.close(() => resolve(port)); });
});

/// Each limit Kimi reports, as { name, usedPct, resetTime }. A limit without a number is left out.
export function kimiLimits(answer) {
  const usages = asRecord(asRecord(asRecord(answer)?.data)?.quota)?.usages;
  return LIMITS.flatMap(([key, name]) => {
    const row = asRecord(asRecord(usages)?.[key]), ratio = asNumber(row?.usedRatio);
    return ratio == null || !Number.isFinite(ratio) ? []
      : [{ name, usedPct: Math.min(100, Math.max(0, Math.round(ratio * 100))), resetTime: asString(row.resetAt) || null }];
  });
}

// One JSON line on stdout says the server is up and carries a token that lives as long as it does.
function whenReady(child) {
  return new Promise((resolve, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error("Kimi Code did not start in time")), START_MS);
    const settle = (act, value) => { clearTimeout(timer); act(value); };
    child.once("error", error => settle(reject, error));
    child.once("exit", code => settle(reject, new Error(`Kimi Code stopped early (exit ${code})`)));
    child.stdout.on("data", data => {
      text = (text + data).slice(-65_536);
      for (const line of text.split("\n").slice(0, -1)) {
        try { const ready = JSON.parse(line); if (ready?.token) return settle(resolve, String(ready.token)); } catch { /* a log line */ }
      }
    });
  });
}

function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    const hard = setTimeout(() => child.kill("SIGKILL"), STOP_MS);
    child.once("exit", () => { clearTimeout(hard); resolve(); });
    child.kill("SIGTERM");
  });
}

/// The tightest limit as a quota row, or null when Kimi Code is not installed here.
export async function kimiProgramUsage(home) {
  const program = kimiProgram(home);
  if (!existsSync(program)) return null;
  const port = await freePort();
  const child = spawn(program, ["web", "--json", "--no-open", "--port", String(port)],
    { cwd: tmpdir(), env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "ignore"] });
  try {
    const token = await whenReady(child);
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/oauth/usage`,
      { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(ANSWER_MS) });
    const answer = await response.json().catch(() => null);
    const limits = kimiLimits(answer);
    if (!response.ok || !limits.length) throw new Error(`Kimi Code gave no usage (HTTP ${response.status})`);
    const [tightest, ...others] = [...limits].sort((a, b) => b.usedPct - a.usedPct);
    const rest = others.map(row => `${row.name} ${100 - row.usedPct}% left`).join(", ");
    return { remainingPct: 100 - tightest.usedPct, window: tightest.name, resetTime: tightest.resetTime, plan: "coding",
      detail: `${100 - tightest.usedPct}% left, ${tightest.name}${rest ? ` (${rest})` : ""}`, via: "Kimi Code" };
  } finally { await stop(child); }
}
