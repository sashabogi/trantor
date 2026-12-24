// One writer at a time for a small file that many commands read, change and write back (#17989).
import { linkSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { processFamily, sameStart } from "./session-instances.mjs";

const WAIT_MS = 10_000, STEP_MS = 10, STEAL_STUCK_MS = 5000;
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let start;

function holderOf(lock) {
  try { return JSON.parse(readFileSync(lock, "utf8")); } catch { return null; }
}

/** Dead for certain: no such process, or its number now belongs to another one. */
function gone({ pid, start: began }) {
  try { process.kill(Number(pid), 0); } catch (error) { return error.code === "ESRCH"; }
  return sameStart(began, processFamily(Number(pid))?.start) === false;
}

function take(lock, mine) {
  try { linkSync(mine, lock); return true; } catch (error) { if (error.code === "EEXIST") return false; throw error; }
}

// Only one may clear a dead holder's lock, and it looks again once it is that one. A second look by two
// at once could remove the lock of whoever came in between.
function clearDead(lock, mine) {
  const seen = holderOf(lock);
  if (!seen || !gone(seen)) return;
  const steal = `${lock}.steal`;
  if (!take(steal, mine)) {
    try { if (Date.now() - statSync(steal).ctimeMs > STEAL_STUCK_MS && gone(holderOf(steal) ?? { pid: 0 })) rmSync(steal, { force: true }); } catch { /* it was just given back */ }
    return;
  }
  try { if (holderOf(lock)?.id === seen.id) rmSync(lock, { force: true }); }
  finally { rmSync(steal, { force: true }); }
}

/** Runs change while no other process holds the file. change must be short and must not wait. */
export function withFileLock(path, change) {
  start ??= processFamily(process.pid)?.start || "";
  const lock = `${path}.lock`, id = randomUUID(), mine = `${lock}.${id}`;
  writeFileSync(mine, JSON.stringify({ pid: process.pid, start, id }), { mode: 0o600 });
  try {
    for (const until = Date.now() + WAIT_MS; !take(lock, mine); pause(STEP_MS)) {
      if (Date.now() > until) throw new Error(`${path} is held by process ${holderOf(lock)?.pid ?? "unknown"}; try again`);
      clearDead(lock, mine);
    }
  } finally { rmSync(mine, { force: true }); }
  try { return change(); } finally { if (holderOf(lock)?.id === id) rmSync(lock, { force: true }); }
}
