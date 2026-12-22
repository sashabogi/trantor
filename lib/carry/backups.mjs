// #17754: recover in a new folder, without contacting the vault or borrowing the checkout's objects.
import { closeSync, existsSync, fsyncSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CarryStop, git, onDisk, readBlobs } from "./git.mjs";
import { treeEntries } from "./manifest.mjs";
import { safeBranch } from "./policy.mjs";
import { shallowOf, sideGit, writeShallow } from "./store.mjs";
import { backupRoot, look, parentsOf } from "./transaction.mjs";

export function archive(ctx, side, dir, commit) {
  const fd = openSync(join(dir, "snapshot.pack"), "wx", 0o600);
  try {
    sideGit(ctx, side, ["pack-objects", "--revs", "--stdout", "-q"], { input: commit + "\n", stdio: ["pipe", fd, "pipe"] });
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return { commit, format: side.format, shallow: shallowOf(side.dir) };
}

export function describeBackup(project, dir) {
  const id = dir.split("/").at(-1);
  return { id, dir, command: `trantor carry backups ${project} --restore ${id}` };
}

function extract(ctx, backup) {
  const meta = JSON.parse(readFileSync(join(backup.dir, "journal.json")));
  const dir = mkdtempSync(join(backup.dir, "recovered-"));
  const run = (args, options) => git(ctx, dir, args, { isolated: true, ...options });
  run(["init", "--quiet", "--template=", "--object-format=" + meta.format]);
  writeShallow(join(dir, ".git"), meta.shallow);
  const fd = openSync(join(backup.dir, "snapshot.pack"), "r");
  try { run(["index-pack", "--stdin"], { stdio: [fd, "pipe", "pipe"] }); }
  finally { closeSync(fd); }
  run(["update-ref", "refs/trantor/recovered", meta.commit]);
  if (safeBranch(meta.branch)) run(["symbolic-ref", "HEAD", "refs/heads/" + meta.branch]);
  if (meta.head) run(["update-ref", ...(meta.branch ? [] : ["--no-deref"]), "HEAD", meta.head]);
  run(["read-tree", meta.commit + "^1"]);
  const blobs = new Map();
  for (const [path, { mode, oid }] of treeEntries(ctx, { dir }, meta.commit)) {
    for (const parent of parentsOf(path)) {
      const folder = onDisk(dir, parent);
      if (!look(folder)) mkdirSync(folder);
      else if (!look(folder).isDirectory()) throw new CarryStop("error", "a backup path is not a folder");
    }
    const dest = onDisk(dir, path);
    if (mode === "160000") { mkdirSync(dest); continue; }
    if (!blobs.has(oid)) blobs.set(oid, []);
    blobs.get(oid).push({ dest, mode });
  }
  readBlobs(ctx, dir, [...blobs.keys()], { isolated: true, onBlob: (oid, data) => {
    for (const { dest, mode } of blobs.get(oid)) {
      if (mode === "120000") symlinkSync(data, dest);
      else writeFileSync(dest, data, { flag: "wx", mode: mode === "100755" ? 0o755 : 0o644 });
    }
  } });
  return dir;
}

export function backups(ctx, project, id) {
  const root = backupRoot(ctx.env, project);
  const entries = existsSync(root) ? readdirSync(root, { withFileTypes: true }) : [];
  const list = entries.filter(entry => entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name))
    .map(entry => describeBackup(project, join(root, entry.name)))
    .filter(entry => existsSync(join(entry.dir, "journal.json")))
    .map(entry => {
      try {
        const { time, head, branch, ref } = JSON.parse(readFileSync(join(entry.dir, "journal.json")));
        return { ...entry, time, head, branch, ref };
      } catch { return { ...entry, problem: "the journal is unreadable. The raw backup files are still in this directory" }; }
    }).sort((a, b) => (b.time ?? "").localeCompare(a.time ?? ""));
  if (!id) return { project, status: "ok", backups: list, message: `${list.length} local backup(s) in ${root}` };
  const match = list.find(entry => entry.id === id);
  if (!match) throw new CarryStop("error", "no such backup in " + root);
  const dir = extract(ctx, match);
  return { project, status: "restored", dir, backup: match, message: "Recovered a separate checkout in " + dir };
}
