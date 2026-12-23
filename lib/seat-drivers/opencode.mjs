// opencode, and every provider that runs inside it (glm, qwen, deepseek, openrouter, any brought one).
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { realOr, sumUsage, usageOf, validWindow } from "./records.mjs";
import { sqliteRows } from "./sqlite.mjs";

// The reader emits one `input|output|cacheRead|cacheWrite` row per in-window assistant message;
// this parser sums them. No rows at all = unknown, not zero.
export function sumOcRows(text) {
  return sumValueRows(String(text || "").split("\n").filter((l) => l.trim() !== "").map((l) => l.split("|")));
}

function sumValueRows(rows) {
  const parts = rows.map((cols) => (cols.length === 4 ? usageOf(...cols) : null));
  return parts.includes(null) ? null : sumUsage(parts);
}

// The one sqlite read (#14663: node:sqlite first, CLI fallback), fail-open. Window is the turn (a
// resumed session's older messages carry older time_created values and drop out).
export function ocTurnUsage(dbPath, sessionId, sinceMs, untilMs, run = spawnSync) {
  if (!dbPath || !/^ses_[A-Za-z0-9]+$/.test(String(sessionId || ""))) return null;
  if (!validWindow(sinceMs, untilMs)) return null;
  const q = `SELECT json_extract(data,'$.tokens.input') AS c0, json_extract(data,'$.tokens.output') AS c1,`
    + ` json_extract(data,'$.tokens.cache.read') AS c2, json_extract(data,'$.tokens.cache.write') AS c3`
    + ` FROM message WHERE session_id='${String(sessionId).replaceAll("'", "''")}'`
    + ` AND json_extract(data,'$.role')='assistant'`
    + ` AND time_created>=${Math.floor(sinceMs)} AND time_created<=${Math.ceil(untilMs)};`;
  const rows = sqliteRows(dbPath, q, run);
  if (!rows) return null;
  return sumValueRows(rows);
}

// #6154/#14663: the newest opencode session id recorded for a worktree — the resume pin AND the
// session the usage read sums. Directory spellings are the runner's cwd plus its realpath.
export function ocSessionId(dbPath, dirs) {
  const list = (Array.isArray(dirs) ? dirs : [dirs]).filter((d) => String(d || "").trim() !== "")
    .map((d) => `'${String(d).replaceAll("'", "''")}'`).join(", ");
  if (!dbPath || !list) return "";
  const rows = sqliteRows(dbPath, `SELECT id FROM session WHERE directory IN (${list}) ORDER BY time_updated DESC LIMIT 1;`);
  const id = rows && rows.length ? String(rows[0][0]).trim() : "";
  return /^ses_[A-Za-z0-9]+$/.test(id) ? id : "";
}

const dbOf = ({ db, home = homedir(), env = process.env }) =>
  db || join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "opencode.db");

export const opencode = {
  name: "opencode",
  capabilities: { resume: true, picksSessionId: false, modelFlag: "-m", stepUsage: false, activity: true },
  usage: (turn) => ocTurnUsage(dbOf(turn), turn.sid, turn.since, turn.until ?? Date.now()),
  stepUsage: () => null,
  model: () => null,
  // opencode stores the directory as it sees its cwd, on macOS the /private spelling: ask for both.
  sessionId: (turn) => ocSessionId(dbOf(turn), [...new Set([turn.cwd, realOr(turn.cwd)])]),
  // Without an id the next turn starts fresh: opencode's own "continue" takes any project's last session.
  resumeArgs: (sid) => (sid ? ["-s", sid] : []),
};
