// #18253: the folder one checkout has on the other machine. Files that came with a sync go when they are
// gone at home; what a job made there stays for the next one. The sweep ages a copy the way it
// always did (two weeks); a keeper-placed run passes its own shorter keep so a hub-chosen copy
// goes after a day of no use (#19113 G of #19274).
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { holdFileLock } from "../file-lock.mjs";

const MARKER = ".trantor-run.json";
const KEEP_MS = 14 * 24 * 60 * 60_000;
export const KEEPER_COPY_KEEP_MS = Number(process.env.TRANTOR_RUN_COPY_KEEP_MS || 24 * 60 * 60_000);

const readJson = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
const kindOf = path => { try { return lstatSync(path); } catch { return null; } };

/** Says that a folder is ours to remove, and when it was last used. */
export function markUsed(dir, project = "") {
  writeFileSync(join(dir, MARKER), JSON.stringify({ trantorRun: 1, project, usedAt: Date.now() }), { mode: 0o600 });
}

/** Whether a path of the tree really lies in it. A job may have put a link in the place of a folder. */
export function liesIn(tree, path) {
  try {
    const parent = realpathSync(dirname(join(tree, path))), root = realpathSync(tree);
    return parent === root || parent.startsWith(root + sep);
  } catch { return false; }
}

function removeFile(tree, path) {
  const at = join(tree, path);
  const kind = liesIn(tree, path) && kindOf(at);
  if (!kind || kind.isDirectory()) return;
  rmSync(at, { force: true });
  for (let dir = dirname(at); dir !== tree; dir = dirname(dir)) {
    try { rmdirSync(dir); } catch { return; }
  }
}

function makeLink(tree, [path, target]) {
  mkdirSync(dirname(join(tree, path)), { recursive: true });
  if (!liesIn(tree, path)) return;
  rmSync(join(tree, path), { recursive: true, force: true });
  symlinkSync(target, join(tree, path));
}

function changedSince(path, since) {
  const kind = kindOf(path);
  if (!kind) return false;
  if (kind.ctimeMs >= since) return true;
  return kind.isDirectory() && readdirSync(path).some(name => changedSince(join(path, name), since));
}

/** Waits until no other run of the same checkout uses the folder. Null when signal ended the wait. */
export async function openFolder({ root, key, project, signal, say }) {
  const dir = join(root, key), tree = join(dir, "tree");
  const listPath = join(dir, "files.json");
  let release = null;
  for (let told = false; !release; ) {
    if (signal.aborted) return null;
    release = await holdFileLock(dir, { waitMs: 1000, onWait: () => {
      if (!told) say("waiting for another run of this checkout to end");
      told = true;
    } });
  }
  mkdirSync(tree, { recursive: true });
  markUsed(dir, project);
  return {
    dir, tree,
    /** Before the sync: what is no longer in the project goes, and the new list is kept for the next time. */
    prepare({ files, links }) {
      const present = new Set([...files, ...links.map(([path]) => path)]);
      for (const path of readJson(listPath) ?? []) if (!present.has(path)) removeFile(tree, path);
      writeFileSync(listPath, JSON.stringify([...present]));
    },
    makeLinks(links) { for (const link of links) makeLink(tree, link); },
    /** A failed job passes when it began, so what an earlier one left does not look like its result. */
    hasResult(path, since) { return liesIn(tree, path) && changedSince(join(tree, path), since); },
    close() {
      markUsed(dir, project);
      release();
    },
  };
}

const lastUse = dir => {
  const marker = readJson(join(dir, MARKER));
  return marker?.trantorRun === 1 && Number.isFinite(marker.usedAt) ? marker.usedAt : Infinity;
};

/** Removes folders no run has used for keepMs (two weeks, or what the caller passes): real
 *  folders right below root that carry our marker and that nobody holds. */
export async function removeOld(root, now = Date.now(), keepMs = KEEP_MS) {
  const old = dir => now - lastUse(dir) > keepMs;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const dir = join(root, entry.name);
    if (!entry.isDirectory() || !old(dir)) continue;
    const release = await holdFileLock(dir, { waitMs: 0 });
    if (!release) continue;
    try { if (old(dir)) await rm(dir, { recursive: true, force: true }); }
    catch { /* The next run tries again. */ }
    finally { release(); }
  }
}
