// #17754: keep the original bytes and index independent of Git's object pruning.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync,
  renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CarryStop, gitText, onDisk, readBlobs, shown, syncFolder } from "./git.mjs";
import { carryDir } from "./store.mjs";

export const parentsOf = path => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
export function look(path) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return null; throw error; }
}
const stop = message => { throw new CarryStop("error", message); };
const changed = path => stop(`${shown(path)} changed during restore. Its versions are kept in the backup.`);
const identity = info => info && [info.dev, info.ino].join(":");
const stamp = info => [identity(info), info.size, info.mtimeNs, info.mode].join(":");
const digest = data => createHash("sha256").update(data).digest("hex");
const write = (file, data) => writeFileSync(file, data, { mode: 0o600, flag: "wx", flush: true });

function inspect(file, path) {
  const info = look(file);
  if (!info?.isFile() && !info?.isSymbolicLink()) changed(path);
  let data;
  if (info.isSymbolicLink()) data = readlinkSync(file, { encoding: "buffer" });
  else {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { data = readFileSync(fd); } finally { closeSync(fd); }
  }
  if (stamp(info) !== stamp(look(file) ?? {})) changed(path);
  return { data, stamp: stamp(info), hash: digest(data), link: info.isSymbolicLink(), mode: Number(info.mode & 0o777n) };
}

function parents(root, path, create) {
  for (const name of parentsOf(path)) {
    const folder = onDisk(root, name), info = look(folder);
    if (!info && create) mkdirSync(folder);
    else if (!info?.isDirectory()) changed(name);
  }
}

const activeFile = (ctx, project) => join(carryDir(ctx.env), project + ".active");
export const backupRoot = (env, project) => join(carryDir(env), project + ".backups");
const record = (path, data) => {
  const temp = path + "." + randomUUID();
  write(temp, JSON.stringify(data));
  renameSync(temp, path);
  syncFolder(dirname(path));
};

function install(file, dest, entry) {
  if (entry.link) symlinkSync(readFileSync(file), dest);
  else {
    const temp = file + "." + randomUUID();
    writeFileSync(temp, readFileSync(file), { mode: entry.mode, flag: "wx", flush: true });
    // link is exclusive. An editor creating dest after displacement wins the race.
    try { linkSync(temp, dest); } finally { rmSync(temp, { force: true }); }
  }
}

function restoreDisplaced(dir, entry, target) {
  const displaced = inspect(join(dir, "old-" + entry.key), entry.path);
  let saved = join(dir, "before-" + entry.key);
  if (displaced.hash !== entry.hash || displaced.link !== entry.link) {
    saved = join(dir, "editor-" + entry.key + "-" + randomUUID());
    write(saved, displaced.data);
    syncFolder(dir);
  }
  install(saved, target, displaced);
}

function rollback(dir, journal) {
  const { root, writes, originals, folders } = journal;
  for (const entry of writes) {
    const target = onDisk(root, entry.path);
    const marker = join(dir, "install-" + entry.key);
    if (!look(marker)) continue;
    parents(root, entry.path, false);
    const info = look(target);
    if (!info || info.isDirectory() || (!entry.link && identity(info) !== readFileSync(marker, "utf8"))) continue;
    const current = inspect(target, entry.path);
    if (current.hash !== entry.hash || current.link !== entry.link) continue;
    // Even if an editor races recovery, its file stays in the same listed backup.
    const aside = join(dir, "rollback-" + randomUUID());
    renameSync(target, aside);
    if (inspect(aside, entry.path).stamp !== current.stamp) {
      const raced = inspect(aside, entry.path);
      if (raced.link) symlinkSync(raced.data, target);
      else linkSync(aside, target);
      changed(entry.path);
    }
  }
  for (const path of [...folders].reverse()) {
    const dest = onDisk(root, path);
    if (look(dest)?.isDirectory()) {
      try { rmdirSync(dest); } catch (error) { if (error.code !== "ENOTEMPTY") throw error; }
    }
  }
  for (const entry of originals) {
    const target = onDisk(root, entry.path);
    if (!look(join(dir, "old-" + entry.key))) continue;
    parents(root, entry.path, true);
    if (!look(target)) restoreDisplaced(dir, entry, target);
  }
}

function recover(ctx, project, repo, marker, lock) {
  const file = activeFile(ctx, project);
  if (look(lock) && identity(look(lock)) !== identity(look(marker))) {
    throw new CarryStop("skip", "another git command owns index.lock. Carry cannot remove it");
  }
  if (look(file)) {
    const { dir, root } = JSON.parse(readFileSync(file));
    if (root !== repo.root) stop(`an interrupted restore needs recovery at ${root}. Backup in ${dir}`);
    if (!look(lock)) {
      // A manually removed lock may already have been renamed to the real index.
      rmSync(marker, { force: true });
      write(marker, "");
      syncFolder(dirname(marker));
      linkSync(marker, lock);
    }

    ctx.backup = dir;
    const journal = JSON.parse(readFileSync(join(dir, "journal.json")));
    const atTarget = () => {
      const head = gitText(ctx, root, ["rev-parse", "--verify", "-q", "HEAD"], { soft: true });
      const ref = gitText(ctx, root, ["symbolic-ref", "-q", "HEAD"], { soft: true });
      return (head || null) === journal.target.head && (ref || null) === journal.target.ref;
    };
    if (look(join(dir, "head-moved")) || (look(join(dir, "files-ready")) && atTarget())) {
      const index = join(repo.common, "index");
      const current = look(index) ? digest(readFileSync(index)) : null;
      if (current !== journal.nextIndex) {
        if (current !== journal.oldIndex || !look(lock)) stop("the index changed after an interrupted restore. Check the backup");
        const data = readFileSync(join(dir, "new-index"));
        if (digest(data) !== journal.nextIndex) stop("the saved index is damaged");
        writeFileSync(lock, data, { flush: true });
        renameSync(lock, index);
        syncFolder(repo.common);
      }
    } else rollback(dir, journal);
    rmSync(file);
    ctx.recovery = "Recovered the interrupted restore from " + dir;
  }
  if (look(lock) && identity(look(lock)) === identity(look(marker))) {
    rmSync(lock);
    ctx.recovery ??= "Released the index lock from an interrupted restore";
  }
  rmSync(marker, { force: true });
}

// Only a hard link to our own lock proves ownership after a kill.
export function withIndexLock(ctx, project, repo, work) {
  const marker = join(carryDir(ctx.env), project + ".index-lock"), lock = join(repo.common, "index.lock");
  recover(ctx, project, repo, marker, lock);
  write(marker, "");
  syncFolder(dirname(marker));
  try { linkSync(marker, lock); }
  catch (error) {
    rmSync(marker);
    if (error.code === "EXDEV") stop("the backup folder and checkout must share a filesystem for safe restore");
    if (error.code === "EEXIST") throw new CarryStop("skip", "another git command is running in this checkout");
    throw error;
  }
  try {
    return work(index => {
      writeFileSync(lock, readFileSync(index), { flush: true });
      renameSync(lock, join(repo.common, "index"));
      syncFolder(repo.common);
    });
  } finally {
    if (!look(activeFile(ctx, project))) {
      if (identity(look(lock)) === identity(look(marker))) rmSync(lock, { force: true });
      rmSync(marker, { force: true });
    }
  }
}

export function transact(ctx, side, mine, snapshot, plan, index, backup, moveHead, replaceIndex) {
  const { project } = snapshot.manifest, root = mine.root, id = randomUUID();
  const dir = join(backupRoot(ctx.env, project), id);
  mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  syncFolder(dirname(dir));
  const oldIndex = join(mine.gitDir, "index"), next = readFileSync(index);
  const previous = look(oldIndex) ? readFileSync(oldIndex) : null;
  if (previous) write(join(dir, "index"), previous);
  write(join(dir, "new-index"), next);
  const originals = plan.displace.map((path, key) => {
    parents(root, path, false);
    const { data, ...info } = inspect(onDisk(root, path), path);
    const expected = plan.now.get(path);
    const oid = createHash(side.format).update(`blob ${data.length}\0`).update(data).digest("hex");
    if (expected.oid !== oid || info.link !== (expected.mode === "120000")) changed(path);
    write(join(dir, "before-" + key), data);
    return { path, key, ...info };
  });
  const writes = [], blobs = new Map();
  for (const path of plan.writes) {
    const { mode, oid } = snapshot.work.get(path);
    if (mode === "160000") continue;
    const entry = { path, key: writes.length, mode: mode === "100755" ? 0o755 : 0o644, link: mode === "120000" };
    writes.push(entry);
    if (!blobs.has(oid)) blobs.set(oid, []);
    blobs.get(oid).push(entry);
  }
  readBlobs(ctx, side.dir, [...blobs.keys()], { isolated: true, onBlob: (oid, data) => {
    for (const entry of blobs.get(oid)) {
      if (entry.link && (!data.length || data.includes(0))) stop("invalid link in the snapshot");
      write(join(dir, "next-" + entry.key), data);
      entry.hash = digest(data);
    }
  } });
  const folders = [...new Set(plan.writes.flatMap(parentsOf))].filter(path => !look(onDisk(root, path))?.isDirectory());
  const archived = backup(mine, id, dir);
  const journal = { time: new Date().toISOString(), root, originals, writes, folders, ...archived, branch: mine.branch, head: mine.head,
    target: { head: snapshot.manifest.head, ref: snapshot.manifest.branch && "refs/heads/" + snapshot.manifest.branch },
    oldIndex: previous ? digest(previous) : null, nextIndex: digest(next) };
  record(join(dir, "journal.json"), journal);
  ctx.backup = dir;
  const active = activeFile(ctx, project);
  record(active, { dir, root });
  try {
    for (const entry of originals) {
      const { path, key } = entry;
      parents(root, path, false);
      const target = onDisk(root, path), aside = join(dir, "old-" + key);
      const matches = info => info.stamp === entry.stamp && info.hash === entry.hash;
      if (!matches(inspect(target, path))) changed(path);
      renameSync(target, aside);
      syncFolder(dir);
      if (!matches(inspect(aside, path))) changed(path);
    }
    for (const path of plan.empty) {
      parents(root, path, false);
      rmdirSync(onDisk(root, path));
    }
    for (const entry of writes) {
      parents(root, entry.path, true);
      const target = onDisk(root, entry.path);
      if (look(target)) changed(entry.path);
      // macOS follows a symlink passed to link(2). Create the link itself exclusively instead.
      if (entry.link) {
        write(join(dir, "install-" + entry.key), "symlink");
        syncFolder(dir);
        symlinkSync(readFileSync(join(dir, "next-" + entry.key)), target);
        continue;
      }
      const incoming = join(dir, "prepared-" + entry.key);
      install(join(dir, "next-" + entry.key), incoming, entry);
      write(join(dir, "install-" + entry.key), identity(look(incoming)));
      syncFolder(dir);
      linkSync(incoming, target);
      rmSync(incoming);
    }
    for (const path of plan.modules) {
      parents(root, path, true);
      if (!look(onDisk(root, path))) mkdirSync(onDisk(root, path));
    }
    for (const entry of writes) {
      parents(root, entry.path, false);
      const current = inspect(onDisk(root, entry.path), entry.path);
      if (current.hash !== entry.hash || current.link !== entry.link) changed(entry.path);
    }
    write(join(dir, "files-ready"), "");
    syncFolder(dir);
    if ((look(oldIndex) ? digest(readFileSync(oldIndex)) : null) !== journal.oldIndex) stop("the index changed during restore");
    if (!moveHead()) stop("the branch moved during restore");
    write(join(dir, "head-moved"), "");
    syncFolder(dir);
    replaceIndex(index);
  } catch (error) {
    if (!look(join(dir, "head-moved"))) {
      rollback(dir, journal);
      rmSync(active);
    }
    throw error;
  }
  rmSync(active);
  syncFolder(dirname(active));
}
