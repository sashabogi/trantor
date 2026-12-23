// codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl, local-date dirs. A resumed session keeps
// appending to its ORIGINAL file, so the last `lookbackDays` of dirs are scanned, and the file is
// matched to the seat by the session_meta record's cwd.
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { inWindow, lastModel, readdirMaybe, realOr, sumUsage, tailRows, usageOf, validWindow } from "./records.mjs";

const ROLLOUT_TAIL = 16 * 1024 * 1024;
const SID_IN_NAME = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.jsonl$/i;

export function codexRolloutCwd(file) {
  let fd;
  try { fd = openSync(file, "r"); } catch { return null; }
  try {
    const buf = Buffer.alloc(8192);
    const m = buf.toString("utf8", 0, readSync(fd, buf, 0, 8192, 0)).match(/^\{"timestamp":"[^"]*"[^\n]*?"type":"session_meta"[^\n]*?"cwd":("(?:[^"\\]|\\.)*")/);
    return m ? JSON.parse(m[1]) : null;
  } catch { return null; }
  finally { try { closeSync(fd); } catch {} }
}

function newestRollout(sessionsRoot, sinceMs, cwd, { nowMs = Date.now(), lookbackDays = 14, accept = () => true } = {}) {
  if (!sessionsRoot || !cwd || !Number.isFinite(sinceMs)) return null;
  const want = realOr(cwd), pad = (n) => String(n).padStart(2, "0");
  let newest = null;
  for (let i = -1; i < lookbackDays; i++) {
    const day = new Date(nowMs - i * 86400000);
    const dir = join(sessionsRoot, String(day.getFullYear()), pad(day.getMonth() + 1), pad(day.getDate()));
    for (const n of readdirMaybe(dir)) {
      if (!n.startsWith("rollout-") || !n.endsWith(".jsonl") || !accept(n)) continue;
      const f = join(dir, n);
      let mt; try { mt = statSync(f).mtimeMs; } catch { continue; }
      if (mt < sinceMs || (newest && mt <= newest.mt)) continue;
      const c = codexRolloutCwd(f);
      if (c && realOr(c) === want) newest = { f, mt };
    }
  }
  return newest?.f || null;
}

export function codexSessionId(sessionsRoot, cwd, sinceMs, options = {}) {
  const file = newestRollout(sessionsRoot, sinceMs, cwd, { ...options, accept: (n) => SID_IN_NAME.test(n) });
  return file ? SID_IN_NAME.exec(basename(file))[1] : "";
}

// input_tokens already includes the cached part, so it is split to keep the cache from counting twice.
function usageRecord(last) {
  if (!last || Array.isArray(last)) return null;
  if (!["input_tokens", "cached_input_tokens", "output_tokens"].some((k) => Object.prototype.hasOwnProperty.call(last, k))) return null;
  const u = usageOf(last.input_tokens, last.output_tokens, last.cached_input_tokens, 0);
  return u && { ...u, input: Math.max(0, u.input - u.cacheRead) };
}

const stepsIn = (rows, sinceMs, untilMs) => rows
  .filter((ev) => ev.payload?.type === "token_count" && inWindow(Date.parse(ev.timestamp || ""), sinceMs, untilMs))
  .map((ev) => ev.payload.info?.last_token_usage).filter(Boolean);

export function codexStepInput(sessionsRoot, sinceMs, cwd, options = {}) {
  const file = newestRollout(sessionsRoot, sinceMs, cwd, options);
  return file ? usageRecord(stepsIn(tailRows(file), sinceMs).at(-1)) : null;
}

export function codexTurnUsage(sessionsRoot, sid, cwd, sinceMs, untilMs, options = {}) {
  if (!sessionsRoot || !sid || !validWindow(sinceMs, untilMs)) return null;
  const file = newestRollout(sessionsRoot, sinceMs, cwd, { nowMs: untilMs, ...options, accept: (n) => n.endsWith(`-${sid}.jsonl`) });
  return file ? sumUsage(stepsIn(tailRows(file, ROLLOUT_TAIL), sinceMs, untilMs).map(usageRecord).filter(Boolean)) : null;
}

export function codexTurnModel(sessionsRoot, sinceMs, cwd, options = {}) {
  const file = newestRollout(sessionsRoot, sinceMs, cwd, options);
  if (!file) return null;
  return lastModel(tailRows(file)
    .filter((ev) => ev.type === "turn_context" && inWindow(Date.parse(ev.timestamp || ""), sinceMs))
    .map((ev) => ev.payload?.model));
}

const rootOf = (turn) => join(turn.home, ".codex", "sessions");

export const codex = {
  name: "codex",
  capabilities: { resume: true, picksSessionId: false, modelFlag: "-m", stepUsage: true, activity: false },
  usage: (turn) => codexTurnUsage(rootOf(turn), turn.sid, turn.cwd, turn.since, turn.until ?? Date.now()),
  stepUsage: (turn) => codexStepInput(rootOf(turn), turn.since, turn.cwd),
  model: (turn) => codexTurnModel(rootOf(turn), turn.since, turn.cwd),
  sessionId: (turn) => codexSessionId(rootOf(turn), turn.cwd, turn.since),
  resumeArgs: (sid, { restored = false } = {}) => ["resume", restored && sid ? sid : "--last"],
};
