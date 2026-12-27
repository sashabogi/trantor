// The local inbox ledger every reader in a session shares (inbox-deliver, stop-inbox, sessionstart, mcp).
// Invariant (#7282): the cursor seeds at runner start (session start when standalone), never at the first successful poll, so a slow
// first poll cannot turn messages that arrived on this session's watch into silently-delivered backlog.
// The start stamp is written before any network I/O, so it cannot fail.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, appendFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { tailRows, readdirMaybe, realOr } from "../../lib/seat-drivers/records.mjs";
import { codexRolloutCwd } from "../../lib/seat-drivers/codex.mjs";
import { kimiWorkdirWires } from "../../lib/seat-drivers/kimi.mjs";
import { sqliteRows } from "../../lib/seat-drivers/sqlite.mjs";

export function ledgerPaths(session, instanceId, dir = join(homedir(), ".agent-bus")) {
  const safe = (session + (instanceId ? `@${String(instanceId).slice(0, 8)}` : "")).replace(/[^A-Za-z0-9_.@-]/g, "_");
  return {
    safe, dir,
    cursorFile: join(dir, `inbox-cursor-${safe}.id`),
    renderedFile: join(dir, `inbox-rendered-${safe}.jsonl`),
    startFile: join(dir, `inbox-start-${safe}.ts`),
    pollStamp: join(dir, `inbox-poll-${safe}.stamp`),
  };
}

// A runner owns the inbox before its CLI finishes starting, and keeps this clock across turns.
export function inboxStart(now = Date.now()) {
  const runner = Number(process.env.TRANTOR_SEAT_BOOT_TS);
  return Number.isFinite(runner) && runner > 0 ? runner : now;
}

// Session start as this ledger knows it: the stamp if one exists, else the owning runner or now.
export function ensureStart(paths, now = Date.now()) {
  try {
    if (existsSync(paths.startFile)) {
      const t = Number(readFileSync(paths.startFile, "utf8"));
      if (Number.isFinite(t) && t > 0) return t;
    }
  } catch {}
  const start = inboxStart(now);
  try { mkdirSync(paths.dir, { recursive: true }); writeFileSync(paths.startFile, String(start)); } catch {}
  return start;
}

// The cursor a fresh ledger starts from: the newest message that predates session start. Anything
// after it is on this session's watch and gets delivered by the normal path.
export function anchorCursor(messages, startTs) {
  startTs = inboxStart(startTs);
  let anchor = 0;
  for (const m of messages || []) {
    if (Number(m.ts) <= startTs && Number(m.id) > anchor) anchor = Number(m.id);
  }
  return anchor;
}

export function parseCursor(raw) {
  const text = String(raw ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function readCursorStrict(paths) {
  try {
    if (!existsSync(paths.cursorFile)) return { exists: false, valid: false, value: 0 };
    const value = parseCursor(readFileSync(paths.cursorFile, "utf8"));
    return value === null
      ? { exists: true, valid: false, value: 0 }
      : { exists: true, valid: true, value };
  } catch {
    return { exists: existsSync(paths.cursorFile), valid: false, value: 0 };
  }
}

export function readCursor(paths) {
  const current = readCursorStrict(paths);
  return current.valid ? current.value : 0;
}

export function writeCursor(paths, cursor, { force = false } = {}) {
  const next = Number(cursor);
  if (!Number.isSafeInteger(next) || next < 0) return false;
  try {
    mkdirSync(paths.dir, { recursive: true });
    if (!force) {
      const current = readCursorStrict(paths);
      if (current.valid && next < current.value) return false;
    }
    const tmp = `${paths.cursorFile}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      writeFileSync(tmp, String(next));
      renameSync(tmp, paths.cursorFile);
      return true;
    } catch {
      try { unlinkSync(tmp); } catch {}
      return false;
    }
  } catch { return false; }
}

// Append one exact page, never a range. Parallel hooks/MCP calls cannot overwrite each other's
// receipts. These say "rendered", not "handled": the runner still needs subsequent model output.
export function recordRendered(paths, messages, source, at = Date.now()) {
  const ids = [...new Set((messages || []).map(m => Number(m.id)).filter(id => Number.isSafeInteger(id) && id > 0))];
  if (!ids.length) return;
  try {
    mkdirSync(paths.dir, { recursive: true });
    appendFileSync(paths.renderedFile, JSON.stringify({ ids, at, source }) + "\n");
  } catch {} // Missing evidence buys a retry; it must never break a tool or hook.
}

export function renderedBefore(paths, since, lastOutputAt) {
  const ids = new Set();
  if (!(lastOutputAt > since)) return ids;
  for (const row of tailRows(paths.renderedFile, 1024 * 1024)) {
    if (!(row.at >= since && row.at < lastOutputAt) || !Array.isArray(row.ids)
      || !["stop", "hook", "inbox", "wait"].includes(row.source)) continue;
    for (const id of row.ids) if (Number.isSafeInteger(id) && id > 0) ids.add(id);
  }
  return ids;
}

// Only native model records count. File mtimes, tool results, usage, and shutdown logs can all
// advance after the final words. Unknown formats fail toward redelivery. Readers are scoped to
// this seat's cwd/session and bounded, just like the existing per-driver usage readers.
export function lastModelOutputAt({ driver, home, cwd, sid, since, until = Date.now(), transcriptDir, db }) {
  const inTurn = t => Number.isFinite(t) && t >= since && t <= until;
  const newest = files => files.map(file => {
    try { return { file, at: statSync(file).mtimeMs }; } catch { return { file, at: 0 }; }
  }).filter(f => f.at >= since).sort((a, b) => b.at - a.at)[0]?.file;
  let file = "", outputTime;
  if (driver === "claude") {
    file = sid ? join(transcriptDir, `${sid}.jsonl`)
      : newest(readdirMaybe(transcriptDir).filter(n => n.endsWith(".jsonl")).map(n => join(transcriptDir, n)));
    outputTime = row => row.type === "assistant" && !row.isSidechain && row.message?.role === "assistant"
      && row.message?.content?.some(part => ["text", "tool_use"].includes(part.type)) ? Date.parse(row.timestamp) : 0;
  } else if (driver === "codex") {
    const root = join(home, ".codex", "sessions"), files = [];
    for (let i = -1; i < 14; i++) {
      const day = new Date(until - i * 86400000);
      const dir = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
      for (const n of readdirMaybe(dir)) {
        if (!n.startsWith("rollout-") || !n.endsWith(".jsonl") || (sid && !n.endsWith(`-${sid}.jsonl`))) continue;
        const path = join(dir, n);
        if (realOr(codexRolloutCwd(path)) === realOr(cwd)) files.push(path);
      }
    }
    file = newest(files);
    outputTime = row => row.type === "response_item" && (row.payload?.role === "assistant"
      || ["function_call", "custom_tool_call"].includes(row.payload?.type)) ? Date.parse(row.timestamp) : 0;
  } else if (driver === "kimi") {
    const files = kimiWorkdirWires(join(home, ".kimi-code", "sessions"), cwd, since);
    file = files.find(path => !sid || path.includes(`/${sid}/agents/main/`));
    outputTime = row => (row.agentId === undefined || row.agentId === "main") && row.type === "context.append_loop_event"
      && (row.event?.type === "tool.call" || (row.event?.type === "content.part" && row.event?.part?.type === "text"))
      ? Number(row.event.startedAt || row.time) : 0;
  } else if (driver === "opencode" && /^ses_[A-Za-z0-9]+$/.test(sid || "") && db) {
    const rows = sqliteRows(db, `SELECT MAX(m.time_created) AS c0 FROM message m WHERE m.session_id='${sid}'`
      + ` AND json_extract(m.data,'$.role')='assistant' AND m.time_created>=${Math.floor(since)} AND m.time_created<=${Math.ceil(until)}`
      + ` AND EXISTS (SELECT 1 FROM part p WHERE p.message_id=m.id AND (json_extract(p.data,'$.type')='tool'`
      + ` OR (json_extract(p.data,'$.type')='text' AND length(json_extract(p.data,'$.text'))>0)));`);
    const at = Number(rows?.[0]?.[0]);
    return inTurn(at) ? at : 0;
  }
  if (!file || !outputTime) return 0;
  let last = 0;
  for (const row of tailRows(file, 1024 * 1024)) {
    const at = outputTime(row);
    if (inTurn(at)) last = Math.max(last, at);
  }
  return last;
}
