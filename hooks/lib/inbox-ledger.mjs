// The local inbox ledger every reader in a session shares (inbox-deliver, stop-inbox, sessionstart, mcp).
// Invariant (#7282): the cursor seeds at SESSION START, never at the first successful poll, so a slow
// first poll cannot turn messages that arrived on this session's watch into silently-delivered backlog.
// The start stamp is written before any network I/O, so it cannot fail.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

export function ledgerPaths(session, instanceId, dir = join(homedir(), ".agent-bus")) {
  const safe = (session + (instanceId ? `@${String(instanceId).slice(0, 8)}` : "")).replace(/[^A-Za-z0-9_.@-]/g, "_");
  return {
    safe, dir,
    cursorFile: join(dir, `inbox-cursor-${safe}.id`),
    startFile: join(dir, `inbox-start-${safe}.ts`),
    pollStamp: join(dir, `inbox-poll-${safe}.stamp`),
  };
}

// Session start as this ledger knows it: the stamp if one exists, else now (written for next time).
export function ensureStart(paths, now = Date.now()) {
  try {
    if (existsSync(paths.startFile)) {
      const t = Number(readFileSync(paths.startFile, "utf8"));
      if (Number.isFinite(t) && t > 0) return t;
    }
  } catch {}
  try { mkdirSync(paths.dir, { recursive: true }); writeFileSync(paths.startFile, String(now)); } catch {}
  return now;
}

// The cursor a fresh ledger starts from: the newest message that predates session start. Anything
// after it is on this session's watch and gets delivered by the normal path.
export function anchorCursor(messages, startTs) {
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
