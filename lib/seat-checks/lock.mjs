// #17851: one check at a time on this machine. Separate from the heavy gate, whose slots the check
// itself may need while it runs.
import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { owner, ownerAlive } from "./process.mjs";

const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };
const drop = path => { try { unlinkSync(path); } catch { /* already gone */ } };

function held(text) {
  try { return ownerAlive(JSON.parse(text)); } catch { return false; }
}

// The file appears with its content or not at all, so a waiter never reads a half written one.
function place(path, text) {
  const temp = `${path}.${randomBytes(6).toString("hex")}`;
  writeFileSync(temp, text, { mode: 0o600 });
  try { linkSync(temp, path); return true; } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return false;
  } finally { drop(temp); }
}

// Two waiters can both see a dead holder. The rename lets one of them take the old file away, and
// the text shows whether it took a new holder's file by mistake.
function clear(path, text) {
  const aside = `${path}.${randomBytes(6).toString("hex")}`;
  try { renameSync(path, aside); } catch { return; }
  const taken = read(aside);
  if (taken !== text) place(path, taken);
  drop(aside);
}

/// Waits its turn. A holder keeps the lock as long as it lives, however long that is. stopReason is
/// asked while waiting, and its answer ends the wait.
export async function takeLock(path, { stopReason = async () => "", waitMs = 60 * 60_000, tickMs = 2000 } = {}) {
  mkdirSync(dirname(path), { recursive: true });
  const mine = JSON.stringify({ ...owner(), id: randomBytes(6).toString("hex") });
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (place(path, mine)) return { release() { if (read(path) === mine) drop(path); } };
    const text = read(path);
    if (!text) continue;
    if (!held(text)) { clear(path, text); continue; }
    const stopped = await stopReason();
    if (stopped) return { stopped };
    if (Date.now() >= deadline) return { busy: true };
    await new Promise(done => setTimeout(done, tickMs));
  }
}
