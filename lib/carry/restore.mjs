// #17754: puts a snapshot into a checkout, or onto a branch of its own when the checkout has other work.
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { CarryStop, TARGET_REFLOG, bytes, git, gitText, isAncestor, onDisk, readBlobs, shown } from "./git.mjs";
import { refPart } from "./policy.mjs";
import { treeEntries } from "./manifest.mjs";
import { shallowOf, sideText, writeShallow } from "./store.mjs";

const GITLINK = "160000";
const isolated = { isolated: true };
const look = path => { try { return lstatSync(path); } catch { return null; } };
const parentsOf = path => path.split("/").slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join("/"));

/** Copies missing objects into the checkout as one pack. No refs, hooks or config are involved. */
function importObjects(ctx, side, repo, wanted) {
  const check = gitText(ctx, repo.root, ["cat-file", "--batch-check"], { ...isolated, input: `${wanted.join("\n")}\n` });
  if (!check.split("\n").some(line => line.endsWith(" missing"))) return;
  const have = gitText(ctx, repo.root, ["for-each-ref", "--format=^%(objectname)"], isolated).split("\n").filter(Boolean);
  const file = side.tmp("pack");
  try {
    const out = openSync(file, "wx", 0o600);
    try { git(ctx, side.dir, ["pack-objects", "--revs", "--stdout", "-q"], { ...isolated, input: `${[...wanted, ...have].join("\n")}\n`, stdio: ["pipe", out, "pipe"] }); }
    finally { closeSync(out); }
    const source = openSync(file, "r");
    try { git(ctx, repo.root, ["index-pack", "--stdin"], { ...isolated, stdio: [source, "pipe", "pipe"] }); }
    finally { closeSync(source); }
  } finally { rmSync(file, { force: true }); }
}

/** History cut short by a shallow clone: fine in a new checkout, refused in one with full history. */
function settleShallow(ctx, side, repo, fresh) {
  const own = shallowOf(repo.common);
  const cut = shallowOf(side.dir).filter(line => !own.includes(line));
  if (!cut.length) return;
  writeShallow(side.dir, own);
  const missing = cut.filter(commit => {
    const body = git(ctx, side.dir, ["cat-file", "commit", commit], { ...isolated, soft: true })?.toString("latin1");
    const parents = body === undefined ? null : [...body.split("\n\n")[0].matchAll(/^parent ([0-9a-f]+)$/gm)].map(match => match[1]);
    return !parents || parents.some(parent => git(ctx, repo.root, ["cat-file", "-e", parent], { ...isolated, soft: true }) === null);
  });
  if (missing.length && !fresh) throw new CarryStop("error", "the snapshot comes from a shallow clone and this checkout does not have the older commits it builds on; fetch from the project's own remote first");
  writeShallow(side.dir, [...own, ...missing]);
  if (missing.length) writeShallow(repo.common, [...own, ...missing]);
}

const fold = path => shown(path).normalize("NFC").toLowerCase();

/** Two names this disk would treat as one file, or null. */
function caseClash(entries) {
  const files = new Map(), folders = new Map();
  for (const path of entries.keys()) {
    if (files.has(fold(path))) return [files.get(fold(path)), path];
    files.set(fold(path), path);
    for (const parent of parentsOf(path)) folders.set(fold(parent), path);
  }
  const hit = [...files].find(([key]) => folders.has(key));
  return hit ? [hit[1], folders.get(hit[0])] : null;
}

function planFiles(mine, now, snapshot, ignoreCase) {
  const removals = [...now].filter(([path, entry]) => entry.mode !== GITLINK && (!snapshot.work.has(path) || snapshot.work.get(path).mode === GITLINK)).map(([path]) => path);
  const writes = [...snapshot.work].filter(([path, entry]) => now.get(path)?.oid !== entry.oid || now.get(path)?.mode !== entry.mode).map(([path]) => path);
  const name = ignoreCase ? fold : (path) => path;
  const known = new Set([...now.keys()].map(name)), going = new Set(removals.map(name));
  // Anything on disk that the comparison did not cover (ignored or held back) must survive.
  for (const path of [...removals, ...writes]) if (mine.skippedPaths.has(path)) return { blocked: `${shown(path)} here has changes that are never carried` };
  for (const path of writes) {
    if (snapshot.work.get(path).mode === GITLINK) continue;
    const info = look(onDisk(mine.root, path));
    if (info && !known.has(name(path)) && !(info.isDirectory() && [...going].some(gone => gone.startsWith(`${name(path)}/`)))) return { blocked: `${shown(path)} already exists here and git ignores it` };
    for (const parent of parentsOf(path)) {
      const above = look(onDisk(mine.root, parent));
      if (above && !above.isDirectory() && !going.has(name(parent))) return { blocked: `${shown(parent)} here is not a folder` };
    }
  }
  return { removals, writes };
}

/** Why the snapshot cannot simply replace what is here, or "". */
function conflict(ctx, repo, mine, manifest) {
  const local = manifest.branch ? gitText(ctx, repo.root, ["rev-parse", "--verify", "-q", `refs/heads/${manifest.branch}^{commit}`], { ...isolated, soft: true }) : "";
  if (mine.held) return "this checkout has commits that are never carried, so the two cannot be compared";
  const moves = manifest.branch !== mine.branch;
  if (moves && local && (!manifest.head || !isAncestor(ctx, repo.root, local, manifest.head, isolated))) return `branch ${manifest.branch} here has commits the snapshot does not`;
  if (moves && local) {
    const used = gitText(ctx, repo.root, ["worktree", "list", "--porcelain"], isolated).split("\n").includes(`branch refs/heads/${manifest.branch}`);
    if (used) return `branch ${manifest.branch} is open in another worktree here`;
  }
  // The other machine started from exactly this state, so its snapshot already contains it.
  if (manifest.lineage.includes(mine.id)) return "";
  if (mine.dirty) return "this checkout has its own uncommitted changes";
  if (mine.realHead && (!moves || !mine.branch) && (!manifest.head || !isAncestor(ctx, repo.root, mine.realHead, manifest.head, isolated))) {
    return "this checkout and the snapshot have different commits";
  }
  if (mine.realHead && !manifest.head) return "this checkout and the snapshot have different commits";
  return "";
}

function removeFile(root, path) {
  if (parentsOf(path).some(parent => !look(onDisk(root, parent))?.isDirectory())) return;
  const target = onDisk(root, path);
  if (look(target)?.isDirectory() !== false) return;
  unlinkSync(target);
  for (const parent of parentsOf(path).reverse()) {
    try { rmdirSync(onDisk(root, parent)); } catch { return; }
  }
}

function writeFile(root, path, entry, data) {
  for (const parent of parentsOf(path)) {
    const folder = onDisk(root, parent), info = look(folder);
    if (!info) mkdirSync(folder);
    else if (!info.isDirectory()) throw new CarryStop("error", `${shown(parent)} is not a folder any more`);
  }
  const target = onDisk(root, path);
  if (entry.mode === GITLINK) { if (!look(target)) mkdirSync(target); return; }
  if (look(target)?.isDirectory()) rmdirSync(target);
  const temp = onDisk(root, [...path.split("/").slice(0, -1), `.trantor-carry-${randomUUID()}`].join("/"));
  try {
    if (entry.mode === "120000") symlinkSync(data, temp);
    else writeFileSync(temp, data, { flag: "wx", mode: entry.mode === "100755" ? 0o777 : 0o666 });
    renameSync(temp, target);
  } finally { rmSync(temp, { force: true }); }
}

function applyFiles(ctx, side, repo, mine, snapshot, plan, index) {
  for (const path of plan.removals) removeFile(mine.root, path);
  // Files unchanged since staging go through git, so line endings follow this checkout's rules.
  const plain = path => snapshot.index.get(path)?.oid === snapshot.work.get(path).oid && snapshot.index.get(path)?.mode === snapshot.work.get(path).mode && snapshot.work.get(path).mode !== GITLINK;
  const raw = new Map();
  for (const path of plan.writes.filter(path => !plain(path))) {
    const entry = snapshot.work.get(path);
    if (entry.mode === GITLINK) writeFile(mine.root, path, entry);
    else raw.set(entry.oid, [...(raw.get(entry.oid) ?? []), path]);
  }
  readBlobs(ctx, side.dir, [...raw.keys()], { isolated: true, onBlob: (oid, data) => {
    for (const path of raw.get(oid)) writeFile(mine.root, path, snapshot.work.get(path), data);
  } });
  const checkout = plan.writes.filter(plain);
  const env = { GIT_INDEX_FILE: index };
  if (checkout.length) git(ctx, mine.root, ["checkout-index", "-f", "-u", "-q", "-z", "--stdin"], { ...isolated, env, input: bytes(`${checkout.join("\0")}\0`) });
  git(ctx, mine.root, ["update-index", "-q", "--refresh", "--ignore-submodules"], { env, soft: true });
}

const updateRefs = (ctx, repo, lines) => git(ctx, repo.root, [...TARGET_REFLOG, "update-ref", "-m", "trantor carry restore", "--stdin"], { ...isolated, input: `${lines.join("\n")}\n`, soft: true }) !== null;

/** Holds git's own index lock, so no other git command runs in the checkout meanwhile. */
function withIndexLock(gitDir, work) {
  const path = join(gitDir, "index.lock");
  let handle;
  try { handle = openSync(path, "wx"); }
  catch (error) { if (error.code === "EEXIST") throw new CarryStop("skip", "another git command is running in this checkout"); throw error; }
  let done = false;
  try {
    return work(index => {
      writeFileSync(handle, readFileSync(index));
      closeSync(handle);
      renameSync(path, join(gitDir, "index"));
      done = true;
    });
  } finally { if (!done) { closeSync(handle); rmSync(path, { force: true }); } }
}

function moveHead(ctx, repo, mine, manifest) {
  if (!manifest.branch) return updateRefs(ctx, repo, ["option no-deref", `update HEAD ${manifest.head}`]);
  const old = gitText(ctx, repo.root, ["rev-parse", "--verify", "-q", `refs/heads/${manifest.branch}`], { ...isolated, soft: true });
  if (manifest.head && manifest.head !== old && !updateRefs(ctx, repo, [`update refs/heads/${manifest.branch} ${manifest.head} ${old || "0".repeat(manifest.head.length)}`])) return false;
  return manifest.branch === mine.branch || git(ctx, repo.root, [...TARGET_REFLOG, "symbolic-ref", "-m", "trantor carry restore", "HEAD", `refs/heads/${manifest.branch}`], { ...isolated, soft: true }) !== null;
}

const stampOf = manifest => `${manifest.time.replace(/\.\d+/, "").replace(/[-:Z]/g, "").replace("T", "-")}-${manifest.id.slice(0, 6)}`;

/** Puts commits on a branch that did not exist before. Running it again finds the same branch. */
function parkBranch(ctx, repo, name, commit) {
  for (const candidate of [name, `${name}-2`, `${name}-3`]) {
    const old = gitText(ctx, repo.root, ["rev-parse", "--verify", "-q", `refs/heads/${candidate}`], { ...isolated, soft: true });
    if (old && isAncestor(ctx, repo.root, commit, old, isolated)) return candidate;
    if (!old && updateRefs(ctx, repo, [`create refs/heads/${candidate} ${commit}`])) return candidate;
  }
  throw new CarryStop("error", `could not create the branch ${name}`);
}

function restoreBranches(ctx, repo, manifest, stamp, applied) {
  const created = [], parked = [];
  const local = new Map(gitText(ctx, repo.root, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"], isolated).split("\n").filter(Boolean).map(line => [line.slice(line.indexOf(" ") + 1), line.split(" ")[0]]));
  const open = new Set(gitText(ctx, repo.root, ["worktree", "list", "--porcelain"], isolated).split("\n"));
  const lower = new Map([...local.keys()].map(name => [name.toLowerCase(), name]));
  for (const { name, sha } of manifest.branches) {
    const old = local.get(name);
    if (name === manifest.branch && (applied || !old)) continue;
    if (old && isAncestor(ctx, repo.root, sha, old, isolated)) continue;
    const free = !old && (lower.get(name.toLowerCase()) ?? name) === name;
    const forward = applied && old && !open.has(`branch refs/heads/${name}`) && isAncestor(ctx, repo.root, old, sha, isolated);
    if ((free || forward) && updateRefs(ctx, repo, [`update refs/heads/${name} ${sha} ${old ?? "0".repeat(sha.length)}`])) { created.push(name); continue; }
    if (name !== manifest.branch) parked.push({ branch: parkBranch(ctx, repo, `carry/${manifest.machine}/${stamp}-${refPart(name)}`, sha), from: name });
  }
  for (const [at, row] of manifest.worktrees.entries()) {
    parked.push({ branch: parkBranch(ctx, repo, `carry/${manifest.machine}/${stamp}-edits-${refPart(row.branch ?? row.name)}-${at + 1}`, row.workCommit), from: row.branch ?? row.name, edits: true });
  }
  return { created, parked };
}

/**
 * Restores a checked snapshot. `mine` is what is here now, `reread` reads it again afterwards.
 * Returns { outcome: "restored" | "already" | "branched", ... }.
 */
export function applySnapshot(ctx, side, repo, snapshot, { fresh, read, onApply }) {
  const { manifest } = snapshot;
  settleShallow(ctx, side, repo, fresh);
  importObjects(ctx, side, repo, [manifest.head, manifest.workCommit, ...manifest.branches.map(row => row.sha), ...manifest.worktrees.map(row => row.workCommit)].filter(Boolean));
  const stamp = stampOf(manifest);
  const matches = state => state.head === manifest.head && !state.held && state.branch === manifest.branch && state.index === manifest.index && state.work === manifest.work;
  const gitDir = gitText(ctx, repo.root, ["rev-parse", "--absolute-git-dir"], isolated);
  const first = withIndexLock(gitDir, replaceIndex => {
    const mine = read(true);
    if (matches(mine)) return { outcome: "already" };
    const clean = manifest.work === manifest.index && (!manifest.head || manifest.index === sideText(ctx, side, ["rev-parse", `${manifest.head}^{tree}`]));
    if (clean && !manifest.lineage.includes(mine.id) && manifest.head && mine.realHead && isAncestor(ctx, repo.root, manifest.head, mine.realHead, isolated)) return { outcome: "already" };
    const ignoreCase = gitText(ctx, repo.root, ["config", "--type=bool", "--default=false", "core.ignoreCase"]) === "true";
    const clash = ignoreCase ? caseClash(snapshot.work) : null;
    let reason = clash ? `${shown(clash[0])} and ${shown(clash[1])} are the same name on this disk` : conflict(ctx, repo, mine, manifest);
    const plan = reason ? null : planFiles(mine, treeEntries(ctx, side, mine.work), snapshot, ignoreCase);
    reason ||= plan.blocked ?? "";
    if (reason) return { outcome: "branched", reason };
    onApply(mine, stamp);
    const index = side.tmp("index");
    try {
      git(ctx, repo.root, ["read-tree", manifest.index], { ...isolated, env: { GIT_INDEX_FILE: index } });
      applyFiles(ctx, side, repo, mine, snapshot, plan, index);
      if (!moveHead(ctx, repo, mine, manifest)) throw new CarryStop("error", "the branch moved while the snapshot was being restored; the files are here but the branch is not");
      replaceIndex(index);
    } finally { rmSync(index, { force: true }); }
    return { outcome: "restored" };
  });
  if (first.outcome === "restored" && !matches(read(false))) throw new CarryStop("error", "the restored files do not match the snapshot; the state from before is kept in the carry store");
  const { created, parked } = restoreBranches(ctx, repo, manifest, stamp, first.outcome === "restored");
  if (first.outcome === "branched") first.branch = parkBranch(ctx, repo, `carry/${manifest.machine}/${stamp}`, manifest.workCommit);
  return { ...first, created, parked };
}

/** A folder a new checkout may go into: missing, or empty. */
export function prepareFolder(ctx, dir, format) {
  if (existsSync(dir) && (!statSync(dir).isDirectory() || readdirSync(dir).length)) {
    throw new CarryStop("error", `${dir} already has files and is not a git checkout; move it away or make it one first`);
  }
  mkdirSync(dir, { recursive: true });
  git(ctx, dir, ["init", "--quiet", "--template=", `--object-format=${format}`], isolated);
}
