// kimi: ~/.kimi-code/sessions/<wd>/<sid>/agents/main/wire.jsonl, found by the runner's sid (the
// printed `kimi -r <sid>` id) so a sibling seat's wire is never read. One usage.record per step.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";
import { inWindow, lastModel, readdirMaybe, sumUsage, tailRows, usageOf, validWindow } from "./records.mjs";

// The tail for a TURN sum must be generous: usage records interleave with giant tool-result lines.
const WIRE_TAIL = 16 * 1024 * 1024;
// kimi prints this hint on stderr as it exits.
const RESUME_HINT = /To resume this session:\s*kimi (?:-r|-S|--session) (\S+)/g;

function kimiWireFile(sessionsRoot, sid, sinceMs) {
  if (!sessionsRoot || !sid || !Number.isFinite(sinceMs)) return null;
  for (const wd of readdirMaybe(sessionsRoot)) {
    const file = join(sessionsRoot, wd, String(sid), "agents", "main", "wire.jsonl");
    try { if (statSync(file).isFile()) return file; } catch {}
  }
  return null;
}

const usageRecord = (u) => usageOf(u.inputOther, u.output, u.inputCacheRead, u.inputCacheCreation);
const stepsIn = (rows, sinceMs, untilMs) => rows
  .filter((ev) => ev.type === "usage.record" && ev.usage && inWindow(Number(ev.time), sinceMs, untilMs)).map((ev) => usageRecord(ev.usage));

export function kimiStepInput(sessionsRoot, sid, sinceMs) {
  const file = kimiWireFile(sessionsRoot, sid, sinceMs);
  return file ? stepsIn(tailRows(file), sinceMs).at(-1) ?? null : null;
}

// #14663: what a whole kimi turn cost, one usage.record per step summed over the turn's window.
// Usage never rides kimi's stdout. Null (no records) leaves the stdout paths standing, never 0 ("free").
export function kimiTurnUsage(sessionsRoot, sid, sinceMs, untilMs) {
  if (!sessionsRoot || !sid || !validWindow(sinceMs, untilMs)) return null;
  const file = kimiWireFile(sessionsRoot, sid, sinceMs);
  return file ? sumUsage(stepsIn(tailRows(file, WIRE_TAIL), sinceMs, untilMs).filter(Boolean)) : null;
}

export function kimiTurnModel(sessionsRoot, sid, sinceMs) {
  const file = kimiWireFile(sessionsRoot, sid, sinceMs);
  if (!file) return null;
  return lastModel(tailRows(file).filter((ev) => ev.type === "usage.record" && inWindow(Number(ev.time), sinceMs)).map((ev) => ev.model));
}

// #15489: a turn that dies before kimi prints its resume hint leaves the runner with no sid (or a
// stale one), so the error sits in the NEWEST session of the seat's own workdir. kimi names that
// dir wd_<basename>_<sha256(cwd)[0:12]>; one worktree per seat keeps a sibling's wire out.
export function kimiWorkdirWires(sessionsRoot, cwd, sinceMs) {
  if (!sessionsRoot || !cwd || !Number.isFinite(sinceMs)) return [];
  const suffix = `_${createHash("sha256").update(String(cwd)).digest("hex").slice(0, 12)}`;
  const wires = [];
  for (const wd of readdirMaybe(sessionsRoot)) {
    if (!wd.endsWith(suffix)) continue;
    for (const session of readdirMaybe(join(sessionsRoot, wd))) {
      const file = join(sessionsRoot, wd, session, "agents", "main", "wire.jsonl");
      try {
        const mtime = statSync(file).mtimeMs;
        if (mtime >= sinceMs) wires.push({ file, mtime });
      } catch {}
    }
  }
  return wires.sort((a, b) => b.mtime - a.mtime).map(w => w.file);
}

function failedTurnEnd(file, sinceMs, untilMs) {
  const last = tailRows(file).filter((ev) => ev.type === "turn.ended" && inWindow(ev.time, sinceMs, untilMs)).at(-1);
  return last?.reason === "failed" && last.error ? last : null;
}

// Kimi's generic failure banner omits the provider error stored in turn.ended (#14525).
export function kimiTurnError(sessionsRoot, sid, sinceMs, untilMs, cwd = "") {
  if (!validWindow(sinceMs, untilMs)) return null;
  const own = kimiWireFile(sessionsRoot, sid, sinceMs);
  // The sid's own wire first; only when it holds no failed turn in the window, the workdir's newest.
  const last = (own && failedTurnEnd(own, sinceMs, untilMs))
    || kimiWorkdirWires(sessionsRoot, cwd, sinceMs).slice(0, 1).map(file => failedTurnEnd(file, sinceMs, untilMs))[0]
    || null;
  if (!last) return null;
  const error = last.error;
  return [error.name, error.code, error.details?.statusCode, error.message]
    // SAFETY: wire JSON is external; only scalar error fields are classification evidence.
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    .filter(value => typeof value === "string" || typeof value === "number").join(": ") || null;
}

const rootOf = (turn) => join(turn.home, ".kimi-code", "sessions");

export const kimi = {
  name: "kimi",
  capabilities: { resume: true, picksSessionId: false, modelFlag: "--model", stepUsage: true, activity: true },
  usage: (turn) => kimiTurnUsage(rootOf(turn), turn.sid, turn.since, turn.until ?? Date.now()),
  stepUsage: (turn) => kimiStepInput(rootOf(turn), turn.sid, turn.since),
  model: (turn) => kimiTurnModel(rootOf(turn), turn.sid, turn.since),
  sessionId: (turn) => [...String(turn.output || "").matchAll(RESUME_HINT)].at(-1)?.[1] || "",
  resumeArgs: (sid) => (sid ? ["-S", sid] : []),
  turnError: (turn) => kimiTurnError(rootOf(turn), turn.sid, turn.since, turn.until ?? Date.now(), turn.cwd),
};
