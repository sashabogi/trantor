// #17754: puts a snapshot into a checkout, or onto a branch of its own when the checkout has other work.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { look, parentsOf, transact, withIndexLock } from "./transaction.mjs";
import { join } from "node:path";
import { CarryStop, TARGET_REFLOG, git, gitText, isAncestor, onDisk, shown } from "./git.mjs";
import { refPart } from "./policy.mjs";
import { treeEntries } from "./manifest.mjs";
import { shallowOf, sideText, writeShallow } from "./store.mjs";

const GITLINK = "160000";
const isolated = { isolated: true };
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
  const going = new Set(removals.map(name)), empty = [], modules = [];
  const covered = path => {
    for (const child of readdirSync(onDisk(mine.root, path), { encoding: "latin1" })) {
      const childPath = path + "/" + child;
      if (look(onDisk(mine.root, childPath))?.isDirectory()) {
        if (now.get(childPath)?.mode === GITLINK || !covered(childPath)) return false;
      } else if (!going.has(name(childPath))) return false;
    }
    if (![...removals].some(gone => gone.startsWith(path + "/"))) return false;
    empty.push(path);
    return true;
  };
  for (const path of [...removals, ...writes]) if (mine.skippedPaths.has(path)) return { blocked: `${shown(path)} here has changes that are never carried` };
  for (const path of writes) {
    const module = snapshot.work.get(path).mode === GITLINK;
    if (module) modules.push(path);
    if (!module && now.get(path)?.mode === GITLINK) return { blocked: `${shown(path)} is a submodule here` };
    let underFile = false;
    for (const parent of parentsOf(path)) {
      if (now.get(parent)?.mode === GITLINK) return { blocked: `${shown(parent)} is a submodule here` };
      const above = look(onDisk(mine.root, parent));
      if (above && !above.isDirectory()) {
        if (!going.has(name(parent))) return { blocked: `${shown(parent)} here is not a folder` };
        underFile = true;
        break;
      }
    }
    if (underFile) continue;
    const info = look(onDisk(mine.root, path));
    if (!info) continue;
    if (info.isDirectory()) {
      if (module && now.get(path)?.mode === GITLINK) continue;
      if (!covered(path)) return { blocked: `${shown(path)} has local contents outside the backup` };
    } else if (!now.has(path) && !going.has(name(path))) return { blocked: `${shown(path)} already exists here and git ignores it` };
  }
  const displace = [...new Set([...removals, ...writes.filter(path => now.has(path) && now.get(path).mode !== GITLINK)])];
  return { displace, now, writes, empty, modules };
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

const updateRefs = (ctx, repo, lines) => git(ctx, repo.root, [...TARGET_REFLOG, "update-ref", "-m", "trantor carry restore", "--stdin"], { ...isolated, input: `${lines.join("\n")}\n`, soft: true }) !== null;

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
  const first = withIndexLock(ctx, manifest.project, repo, replaceIndex => {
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
    const index = side.tmp("index");
    try {
      git(ctx, repo.root, ["read-tree", manifest.index], { ...isolated, env: { GIT_INDEX_FILE: index } });
      transact(ctx, side, mine, snapshot, plan, index, onApply, () => moveHead(ctx, repo, mine, manifest), replaceIndex);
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
