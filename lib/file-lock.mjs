// One writer at a time for a small file that many commands read, change and write back (#17989).
import { linkSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { processFamily, sameStart } from "./session-instances.mjs";

const WAIT_MS = 10_000, STEP_MS = 10, STUCK_MS = 5000;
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

// A lock appears with its content in one step. One that says nothing was left by a crash or a full disk.
function unreadable(lock) {
  try { return !holderOf(lock) && Date.now() - statSync(lock).mtimeMs > 1000; } catch { return false; }
}

// Only one may clear a dead holder's lock, and it looks again once it is that one. A second look by two
// at once could remove the lock of whoever came in between.
function clearDead(lock, mine) {
  const seen = holderOf(lock);
  if (seen ? !gone(seen) : !unreadable(lock)) return;
  const steal = `${lock}.steal`;
  if (!take(steal, mine)) {
    try { if (Date.now() - statSync(steal).ctimeMs > STUCK_MS && gone(holderOf(steal) ?? { pid: 0 })) rmSync(steal, { force: true }); } catch { /* it was just given back */ }
    return;
  }
  try { if (seen ? holderOf(lock)?.id === seen.id : unreadable(lock)) rmSync(lock, { force: true }); }
  finally { rmSync(steal, { force: true }); }
}

function ticket(path) {
  start ??= processFamily(process.pid)?.start || "";
  const lock = `${path}.lock`, id = randomUUID(), mine = `${lock}.${id}`;
  writeFileSync(mine, JSON.stringify({ pid: process.pid, start, id }), { mode: 0o600 });
  return {
    tryTake: () => take(lock, mine) || (clearDead(lock, mine), false),
    drop: () => rmSync(mine, { force: true }),
    release: () => { if (holderOf(lock)?.id === id) rmSync(lock, { force: true }); },
  };
}

/** Runs change while no other process holds the file. change must be short and must not wait. */
export function withFileLock(path, change, { waitMs = WAIT_MS } = {}) {
  const mine = ticket(path);
  try {
    for (const until = Date.now() + waitMs; !mine.tryTake(); pause(STEP_MS)) {
      if (Date.now() > until) throw new Error(`${path} is held by process ${lockHolder(path)?.pid ?? "unknown"}; try again`);
    }
  } finally { mine.drop(); }
  try { return change(); } finally { mine.release(); }
}

/** Who holds the lock now, or null when nobody living does. */
export function lockHolder(path) {
  const holder = holderOf(`${path}.lock`);
  return holder && !gone(holder) ? holder : null;
}

/** For work that takes seconds. Gives the function that releases the lock, or null when waitMs passed. */
export async function holdFileLock(path, { waitMs, onWait = () => {} }) {
  const mine = ticket(path);
  let told = false;
  try {
    for (const until = Date.now() + waitMs; !mine.tryTake(); await new Promise(resolve => setTimeout(resolve, 200))) {
      const holder = lockHolder(path);
      if (!told && holder) { told = true; onWait(holder); }
      if (Date.now() > until) return null;
    }
    return mine.release;
  } finally { mine.drop(); }
}
