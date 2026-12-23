// claude: ~/.claude/projects/<cwd-slug>/*.jsonl, the newest transcript touched in the window;
// assistant rows carry message.usage. Subagent rows (isSidechain) are skipped.
import { statSync } from "node:fs";
import { join } from "node:path";
import { claudeTranscriptDir } from "../duty-nudges.mjs";
import { inWindow, jsonRows, lastModel, readdirMaybe, tailRows, usageOf } from "./records.mjs";

// 1MB, since an assistant line can carry long text.
const TRANSCRIPT_TAIL = 1048576;
const USAGE_KEYS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];
const usageRecord = (u) => usageOf(...USAGE_KEYS.map((key) => u[key]));

// Claude's JSON result (a single envelope or the last result in stream-json) is the turn total.
// Assistant events are deliberately ignored: their per-step counts would double-count the result.
export function claudeTurnUsage(stream) {
  const raw = String(stream || "").trim();
  if (!raw) return null;
  let events;
  try { events = [JSON.parse(raw)]; } catch { events = jsonRows(raw.split("\n")); }
  const u = events.filter((ev) => ev?.type === "result").at(-1)?.usage;
  if (!u || Array.isArray(u) || !USAGE_KEYS.some((k) => Object.prototype.hasOwnProperty.call(u, k))) return null;
  return usageRecord(u);
}

function claudeTranscriptFor(transcriptDir, sinceMs) {
  if (!transcriptDir || !Number.isFinite(sinceMs)) return null;
  let newest = null;
  for (const n of readdirMaybe(transcriptDir)) {
    if (!n.endsWith(".jsonl")) continue;
    const f = join(transcriptDir, n);
    let mt; try { mt = statSync(f).mtimeMs; } catch { continue; }
    if (mt < sinceMs) continue;
    if (!newest || mt > newest.mt) newest = { f, mt };
  }
  return newest?.f || null;
}

function assistantRows(transcriptDir, sinceMs) {
  const file = claudeTranscriptFor(transcriptDir, sinceMs);
  if (!file) return [];
  return tailRows(file, TRANSCRIPT_TAIL)
    .filter((ev) => ev.type === "assistant" && !ev.isSidechain && inWindow(Date.parse(ev.timestamp || ""), sinceMs));
}

export function claudeStepInput(transcriptDir, sinceMs) {
  const last = assistantRows(transcriptDir, sinceMs).map((ev) => ev.message?.usage).filter(Boolean).at(-1);
  return last ? usageRecord(last) : null;
}

export const claudeTurnModel = (transcriptDir, sinceMs) =>
  lastModel(assistantRows(transcriptDir, sinceMs).map((ev) => ev.message?.model));

const dirOf = (turn) => claudeTranscriptDir(turn.cwd, turn.home);

export const claude = {
  name: "claude",
  capabilities: { resume: true, picksSessionId: true, modelFlag: "--model", stepUsage: true, activity: true },
  usage: (turn) => claudeTurnUsage(turn.output),
  stepUsage: (turn) => claudeStepInput(dirOf(turn), turn.since),
  model: (turn) => claudeTurnModel(dirOf(turn), turn.since),
  // The runner picks the id before a fresh turn, so there is nothing to read back.
  sessionId: (turn) => turn.sid || "",
  resumeArgs: (sid, { restored = false } = {}) => (restored && sid ? ["--resume", sid] : ["-c"]),
};
