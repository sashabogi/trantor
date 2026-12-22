// #17754: the only live index lock is the link, one read, and rename window.
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CarryStop, syncFolder } from "./git.mjs";
import { carryDir } from "./store.mjs";

export const digest = data => createHash("sha256").update(data).digest("hex");
export const identity = path => {
  try { const st = lstatSync(path, { bigint: true }); return `${st.dev}:${st.ino}`; }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
};
export const readIndex = path => {
  try { return readFileSync(path); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
};
const equal = (a, b) => a === null ? b === null : b !== null && a.equals(b);
const swapFile = (env, project) => join(carryDir(env), project + ".swap");

export function record(path, value) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600, flush: true });
  renameSync(temp, path);
  syncFolder(dirname(path));
}

export function prepareIndex(env, project, index, data, before) {
  const prepared = join(dirname(index), "carry-index-" + randomUUID());
  writeFileSync(prepared, data, { flag: "wx", mode: 0o600, flush: true });
  syncFolder(dirname(index));
  const swap = { index, prepared, inode: identity(prepared), hash: digest(data), before: before && digest(before) };
  record(swapFile(env, project), swap);
  return swap;
}

export function swapIndex(env, project, swap, before) {
  const lock = swap.index + ".lock";
  linkSync(swap.prepared, lock);
  // No work, subprocess or ref update may enter this window.
  try {
    if (!equal(readIndex(swap.index), before)) {
      throw new CarryStop("decision", "the index changed during restore; the owner's index was kept");
    }
    renameSync(lock, swap.index);
  } catch (error) {
    if (identity(lock) === swap.inode) rmSync(lock);
    throw error;
  }
  syncFolder(dirname(swap.index));
  finishIndex(env, project, swap);
}

export function finishIndex(env, project, swap) {
  rmSync(swapFile(env, project), { force: true });
  rmSync(swap.prepared, { force: true });
}

// Runs before configuration, Git or network access for every carry command.
export function recoverIndex(env, project, movedRoot = "") {
  const file = swapFile(env, project), raw = readIndex(file);
  if (!raw) {
    const marker = join(carryDir(env), project + '.index-lock');
    const owned = identity(marker);
    if (!owned || !movedRoot) return;
    const lock = join(movedRoot, '.git', 'index.lock');
    const found = identity(lock);
    if (found && found !== owned) return;
    if (found) { rmSync(lock); syncFolder(dirname(lock)); }
    rmSync(marker);
    return;
  }
  const swap = JSON.parse(raw);
  const index = movedRoot && !identity(swap.index) ? join(movedRoot, ".git", "index") : swap.index;
  const lock = index + ".lock";
  const inode = identity(lock);
  if (inode) {
    if (!lstatSync(lock).isFile()) return;
    if (inode !== swap.inode && digest(readFileSync(lock)) !== swap.hash) return;
    rmSync(lock);
    syncFolder(dirname(index));
  }
  finishIndex(env, project, swap);
}
