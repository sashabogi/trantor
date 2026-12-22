// #17754: journal before mutation; recovery only advances or keeps the owner's newer bytes.
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync,
  renameSync, rmSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CarryStop, git, gitText, onDisk, readBlobs, shown, syncFolder } from "./git.mjs";
import { digest, identity, prepareIndex, readIndex, record, swapIndex } from "./index.mjs";
import { toWork, toGit } from "./attributes.mjs";
import { carryDir, openRepo, openStore, readState, writeState } from "./store.mjs";
import { readCheckout } from "./snapshot.mjs";
import { treeEntries } from "./manifest.mjs";

export const parentsOf = path => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));
export function look(path) {
  try { return lstatSync(path, { bigint: true }); }
  catch (error) { if (["ENOENT", "ENOTDIR"].includes(error.code)) return null; throw error; }
}
const stamp = info => [info.dev, info.ino, info.size, info.mtimeNs, info.mode].join(":");
const write = (file, data) => writeFileSync(file, data, { mode: 0o600, flag: "wx", flush: true });
const changed = path => { throw new CarryStop("decision", `${shown(path)} changed during restore`); };

function inspect(file, path) {
  const info = look(file);
  if (!info) return null;
  if (!info.isFile() && !info.isSymbolicLink()) return { directory: info.isDirectory() };
  let data;
  if (info.isSymbolicLink()) data = readlinkSync(file, { encoding: "buffer" });
  else {
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try { data = readFileSync(fd); } finally { closeSync(fd); }
  }
  if (stamp(info) !== stamp(look(file) ?? {})) changed(path);
  return { data, stamp: stamp(info), hash: digest(data), link: info.isSymbolicLink(), mode: Number(info.mode & 0o777n) };
}
const same = (a, b) => a?.hash && a.hash === b?.hash && a.link === b.link && (a.link || a.mode === b.mode);

function parents(root, path, create) {
  for (const name of parentsOf(path)) {
    const folder = onDisk(root, name), info = look(folder);
    if (!info && create) mkdirSync(folder);
    else if (info && !info.isDirectory()) changed(name);
  }
}

const activeFile = (ctx, project) => join(carryDir(ctx.env), project + ".active");
export const backupRoot = (env, project) => join(carryDir(env), project + ".backups");
const isolated = { isolated: true };
const head = (ctx, root) => ({
  sha: gitText(ctx, root, ["rev-parse", "--verify", "-q", "HEAD"], { ...isolated, soft: true }) || null,
  ref: gitText(ctx, root, ["symbolic-ref", "-q", "HEAD"], { ...isolated, soft: true }) || null,
});
const sameHead = (a, b) => a.sha === b.sha && a.ref === b.ref;

function finish(ctx, project, dir, mixed) {
  const active = activeFile(ctx, project);
  // Unlink needs no free data blocks. A full disk must not trap the next invocation.
  rmSync(active, { force: true });
  try { record(join(dir, "result.json"), { mixed, finished: new Date().toISOString() }); } catch { /* raw journal and bytes remain usable */ }
  syncFolder(dirname(active));
}

function install(data, target, entry, preparedDir) {
  if (entry.link) symlinkSync(data, target);
  else {
    // Stage on the checkout filesystem. Exclusive link never overwrites an editor's new file.
    const temp = join(preparedDir, randomUUID());
    writeFileSync(temp, data, { flag: "wx", mode: entry.mode, flush: true });
    chmodSync(temp, entry.mode);
    try { linkSync(temp, target); }
    finally { rmSync(temp, { force: true }); }
  }
}

function advance(ctx, project, dir, journal) {
  const { root, originals, writes } = journal;
  const mixed = [], targets = new Map(writes.map(entry => [entry.path, entry]));
  const targetFolders = new Set(writes.flatMap(entry => parentsOf(entry.path)));
  const indexPath = join(journal.gitDir, "index");
  const originalIndex = readIndex(join(dir, "index"));
  if (look(indexPath + ".lock")) return ["another git command owns index.lock"];
  const currentIndex = readIndex(indexPath);
  const indexHash = currentIndex && digest(currentIndex);
  if (indexHash !== journal.oldIndex && indexHash !== journal.nextIndex) return ["the owner changed the index"];
  const currentHead = head(ctx, root);
  if (!sameHead(currentHead, journal.before) && !sameHead(currentHead, journal.target)) return ["the owner changed HEAD"];
  for (const entry of originals) {
    try {
      parents(root, entry.path, false);
      const target = onDisk(root, entry.path), current = inspect(target, entry.path);
      if (!current || same(current, targets.get(entry.path)) || (current.directory && targetFolders.has(entry.path))) continue;
      if (!same(current, entry)) { mixed.push(shown(entry.path)); continue; }
      // Displacement stays on this filesystem and has a journaled, findable name.
      const aside = entry.aside;
      if (look(aside)) { mixed.push(shown(entry.path)); continue; }
      renameSync(target, aside);
      syncFolder(target.subarray(0, target.lastIndexOf(47)));
      syncFolder(dirname(aside));
      const displaced = inspect(aside, entry.path);
      if (!same(displaced, entry) || displaced.stamp !== current.stamp) {
        if (!look(target)) {
          install(displaced.data, target, displaced, journal.preparedDir);
          syncFolder(target.subarray(0, target.lastIndexOf(47)));
        }
        mixed.push(shown(entry.path));
      }
    } catch (error) { mixed.push(`${shown(entry.path)}: ${error.message}`); }
  }
  for (const path of journal.empty) {
    const target = onDisk(root, path);
    if (look(target)?.isDirectory()) {
      try { rmdirSync(target); } catch (error) { if (!['ENOENT', 'ENOTEMPTY'].includes(error.code)) mixed.push(shown(path)); }
    }
  }
  for (const entry of writes) {
    try {
      parents(root, entry.path, true);
      const target = onDisk(root, entry.path), current = inspect(target, entry.path);
      if (same(current, entry)) continue;
      if (current) { mixed.push(shown(entry.path)); continue; }
      install(readFileSync(join(dir, "next-" + entry.key)), target, entry, journal.preparedDir);
      syncFolder(target.subarray(0, target.lastIndexOf(47)));
    } catch (error) { mixed.push(`${shown(entry.path)}: ${error.message}`); }
  }
  for (const path of journal.modules) {
    try { parents(root, path, true); if (!look(onDisk(root, path))) mkdirSync(onDisk(root, path)); }
    catch (error) { mixed.push(`${shown(path)}: ${error.message}`); }
  }
  // Re-read bytes after all installs. Index and refs only advance when files agree.
  for (const entry of writes) {
    try { parents(root, entry.path, false); if (!same(inspect(onDisk(root, entry.path), entry.path), entry)) mixed.push(shown(entry.path)); }
    catch { mixed.push(shown(entry.path)); }
  }
  if (mixed.length) return [...new Set(mixed)];
  const after = head(ctx, root);
  if (!sameHead(after, journal.target)) {
    if (!sameHead(after, journal.before)) return ["the owner changed HEAD"];
    const { ref, sha } = journal.target;
    if (sha) {
      const targetRef = ref || "HEAD", old = ref ? journal.targetOld : journal.before.sha;
      const actual = gitText(ctx, root, ["rev-parse", "--verify", "-q", targetRef], { ...isolated, soft: true });
      if (actual !== sha) git(ctx, root, ["update-ref", ...(!ref ? ["--no-deref"] : []), targetRef, sha, old || "0".repeat(sha.length)], isolated);
    }
    if (ref && after.ref !== ref) git(ctx, root, ["symbolic-ref", "HEAD", ref], isolated);
  }
  if (indexHash !== journal.nextIndex) {
    const swap = prepareIndex(ctx.env, project, indexPath, readFileSync(join(dir, "new-index")), originalIndex);
    swapIndex(ctx.env, project, swap, originalIndex);
  }
  return [];
}

function complete(ctx, project, dir, journal) {
  let mixed;
  try {
    mixed = advance(ctx, project, dir, journal);

  } catch (error) { mixed = [...(mixed ?? []), error.message]; }
  finish(ctx, project, dir, mixed);
  return mixed;
}

export function recoverTransaction(ctx, project, place) {
  const raw = readIndex(activeFile(ctx, project));
  if (!raw) return null;
  const { dir, root } = JSON.parse(raw);
  ctx.backup = dir;
  const journal = JSON.parse(readFileSync(join(dir, "journal.json")));
  let mixed;
  if (journal.version !== 2) mixed = ["this journal predates forward recovery; use the backup command"];
  else if (place !== root || !look(root) || identity(join(root, ".git")) !== journal.gitIdentity) mixed = ["the checkout moved or was replaced"];
  else {
    mixed = complete(ctx, project, dir, journal);
    if (!mixed.length) {
      try {
        const repo = openRepo(ctx, root), side = openStore(ctx, project, { repo });
        const state = readCheckout(ctx, side, repo, root, { parents: new Map(), tainted: new Set(), why: new Map() });
        const held = new Set(journal.held), manifest = journal.manifest;
        const equal = (a, b) => {
          const left = treeEntries(ctx, side, a), right = treeEntries(ctx, side, b);
          return [...new Set([...left.keys(), ...right.keys()])].every(path => held.has(path) ||
            (left.get(path)?.oid === right.get(path)?.oid && left.get(path)?.mode === right.get(path)?.mode));
        };
        if (state.head !== manifest.head || state.branch !== manifest.branch || !equal(state.index, manifest.index) || !equal(state.work, manifest.work)) {
          mixed.push("the finished files differ as Git sees them");
        } else {
          writeState(ctx.env, project, { ...readState(ctx.env, project), root, work: manifest.work, deleted: manifest.deleted,
            stateId: manifest.id, lineage: [...new Set([manifest.id, ...manifest.lineage])], sharedTips: [manifest.head].filter(Boolean),
            restoredFrom: manifest.machine, restoredAt: new Date().toISOString() });
        }
      } catch (error) { mixed.push(error.message); }
    }
    return { ...recoveryResult(project, dir, mixed), verified: !mixed.length };
  }
  if (place && place !== root && identity(join(place, '.git')) === journal.gitIdentity) {
    for (const entry of journal.originals) entry.aside = join(place, '.git', 'carry-displaced', entry.aside.split('/').at(-1));
    journal.preparedDir = join(place, '.git', 'carry-files', journal.preparedDir.split('/').at(-1));
    journal.root = place;
    try { record(join(dir, 'journal.json'), journal); }
    catch { mixed.push('displaced files remain in ' + join(place, '.git', 'carry-displaced')); }
  }
  finish(ctx, project, dir, mixed);
  return recoveryResult(project, dir, mixed);
}

function recoveryResult(project, dir, mixed) {
  const command = `trantor carry backups ${project} --restore ${dir.split('/').at(-1)}`;
  return { project, status: mixed.length ? "decision" : "restored", verified: false,
    message: `Recovered the interrupted restore${mixed.length ? '; mixed paths: ' + mixed.join(', ') : ''}. Backup in ${dir}. Recover with ${command}`,
    notes: ["Recovered the interrupted restore offline"], decisions: mixed, backup: { dir, command, id: dir.split('/').at(-1) } };
}

export function transact(ctx, side, mine, snapshot, plan, index, backup, targetOld) {
  const { project } = snapshot.manifest, root = mine.root, id = randomUUID();
  const dir = join(backupRoot(ctx.env, project), id);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncFolder(dirname(dir));
  const previous = readIndex(join(mine.gitDir, "index")), next = readFileSync(index);
  const beforeHead = { sha: mine.realHead, ref: mine.branch && 'refs/heads/' + mine.branch };
  if ((previous && digest(previous)) !== (mine.indexBytes && digest(mine.indexBytes)) || !sameHead(head(ctx, root), beforeHead)) {
    throw new CarryStop('decision', 'HEAD or the index changed after planning; the checkout was kept');
  }
  if (previous) write(join(dir, "index"), previous);
  write(join(dir, "new-index"), next);
  const preparedDir = join(mine.gitDir, "carry-files", id);
  mkdirSync(preparedDir, {recursive: true, mode: 0o700});
  const displaced = join(mine.gitDir, "carry-displaced");
  mkdirSync(displaced, { recursive: true, mode: 0o700 });
  syncFolder(mine.gitDir);
  const originals = plan.displace.map((path, key) => {
    parents(root, path, false);
    const found = inspect(onDisk(root, path), path);
    if (!found?.data) changed(path);
    const { data, ...info } = found;
    const canonical = toGit(data, plan.attrs.get(path), plan.auto);
    const oid = createHash(side.format).update(`blob ${canonical.length}\0`).update(canonical).digest('hex');
    if (oid !== plan.now.get(path)?.oid) changed(path);
    write(join(dir, "before-" + key), data);
    // The aside is outside a displaced directory, so folder-to-file swaps can finish.
    const aside = join(displaced, `${id}-${key}`);
    return { path, key, aside, ...info };
  });
  const writes = [], blobs = new Map();
  for (const path of plan.writes) {
    const { mode, oid } = snapshot.work.get(path);
    if (mode === '160000') continue;
    const original = originals.find(entry => entry.path === path);
    const permissions = original && !original.link ? original.mode & 0o666 : 0o644;
    const entry = { path, key: writes.length, mode: permissions | (mode === '100755' ? 0o111 : 0), link: mode === '120000' };
    writes.push(entry);
    if (!blobs.has(oid)) blobs.set(oid, []);
    blobs.get(oid).push(entry);
  }
  readBlobs(ctx, side.dir, [...blobs.keys()], { isolated: true, onBlob: (oid, data) => {
    for (const entry of blobs.get(oid)) {
      if (entry.link && (!data.length || data.includes(0))) changed(entry.path);
      const working = entry.link ? data : toWork(data, plan.attrs.get(entry.path), plan.auto, plan.eol);
      write(join(dir, 'next-' + entry.key), working);
      entry.hash = digest(working);
    }
  } });
  const archived = backup(mine, id, dir, plan.displace);
  const journal = { version: 2, time: new Date().toISOString(), root, gitDir: mine.gitDir, gitIdentity: identity(join(root, '.git')),
    originals, writes, preparedDir, empty: plan.empty, modules: plan.modules, ...archived, branch: mine.branch, head: mine.head,
    manifest: snapshot.manifest, held: [...(plan.held ?? [])], before: beforeHead, targetOld: targetOld || null,
    target: { sha: snapshot.manifest.head, ref: snapshot.manifest.branch && 'refs/heads/' + snapshot.manifest.branch },
    oldIndex: previous && digest(previous), nextIndex: digest(next) };
  record(join(dir, 'journal.json'), journal);
  ctx.backup = dir;
  record(activeFile(ctx, project), { dir, root });
  const mixed = complete(ctx, project, dir, journal);
  if (mixed.length) throw new CarryStop('decision', `Mixed restore; changed paths: ${mixed.join(', ')}. Incoming work remains in the carry store`);
}
