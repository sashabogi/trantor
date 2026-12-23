// DeepSeek Harness: usage rides assistant/message events in session.jsonl.zstd.
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { inWindow, jsonRows, readdirMaybe, sumUsage, validWindow } from "./records.mjs";

const USAGE_KEYS = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"];
// dsh logs every step's usage TWICE (assistant/chunk and assistant/message carry the same
// numbers), so only the assistant/message copy counts — the chunk copy would bill double. The
// session's own turn counter is unrelated to the runner's, so the time window is the only filter.
export function dshUsageFromEvent(ev) {
  const u = ev && ev.type === "assistant/message" && ev.data ? ev.data.usage : null;
  // A usage RECORD carries at least one of the four counts; anything else (null, an array, a
  // bare number from a mangled log) is not one and drops out.
  if (!u || !USAGE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(u, k))) return null;
  const g = (k) => { const n = Number(u[k]); return Number.isFinite(n) && n >= 0 ? n : 0; };
  return { input: g("inputTokens"), output: g("outputTokens"), cacheRead: g("cacheReadTokens"), cacheWrite: g("cacheWriteTokens") };
}

export function sumDshLog(text, sinceMs, untilMs) {
  return sumUsage(jsonRows(String(text || "").split("\n"))
    .filter((ev) => inWindow(Number(ev.time), sinceMs, untilMs)).map(dshUsageFromEvent).filter(Boolean));
}

// dsh names a session dir after the cwd it ran in, "/" spelled "-" and a trailing "/" added
// before the wrap: /a/b/dsh -> --a-b-dsh-- (observed on live ~/.dsh/sessions dirs).
export const dshSessionDirName = (cwd) => `-${String(cwd + "/").replaceAll("/", "-")}-`;

// Whether dsh resumed or started fresh is its own business, so scan every session log for this
// cwd and keep only in-window events. A log last written before the window opened can hold none.
export function dshTurnUsage(sessionsRoot, cwd, sinceMs, untilMs, run = spawnSync) {
  if (!sessionsRoot || !cwd || !validWindow(sinceMs, untilMs)) return null;
  const dir = join(sessionsRoot, dshSessionDirName(cwd));
  const parts = [];
  for (const name of readdirMaybe(dir)) {
    if (!name.startsWith("session-")) continue;
    const f = join(dir, name, "session.jsonl.zstd");
    try { if (statSync(f).mtimeMs < sinceMs) continue; } catch { continue; }
    let r;
    try { r = run("zstd", ["-dc", f], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000, maxBuffer: 64 * 1024 * 1024 }); }
    catch { continue; }
    if (!r || r.status !== 0) continue;
    const sum = sumDshLog(r.stdout, sinceMs, untilMs);
    if (sum) parts.push(sum);
  }
  return sumUsage(parts);
}

export const dsh = {
  name: "dsh",
  capabilities: { resume: false, picksSessionId: false, modelFlag: "", stepUsage: false, activity: false },
  usage: (turn) => dshTurnUsage(join(turn.home, ".dsh", "sessions"), turn.cwd, turn.since, turn.until ?? Date.now()),
  stepUsage: () => null,
  model: () => null,
  sessionId: () => "",
  resumeArgs: () => [],
};
