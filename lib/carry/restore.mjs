// #17754: puts a snapshot into a checkout, or onto a branch of its own when the checkout has other work.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { look, parentsOf, transact } from "./transaction.mjs";
import { CarryStop, bytes, git, gitList, gitText, isAncestor, onDisk, shown } from "./git.mjs";
import { attributes, filtered } from "./attributes.mjs";
import { refPart, nameReason } from "./policy.mjs";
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
  return missing.length ? [...own, ...missing] : null;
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

function planFiles(ctx, mine, now, snapshot, ignoreCase, held = new Set()) {
  const removals = [...now].filter(([path, entry]) => !held.has(path) && entry.mode !== GITLINK && (!snapshot.work.has(path) || snapshot.work.get(path).mode === GITLINK)).map(([path]) => path);
  const writes = [...snapshot.work].filter(([path, entry]) => !held.has(path) && (now.get(path)?.oid !== entry.oid || now.get(path)?.mode !== entry.mode)).map(([path]) => path);
  const deleted = new Set(snapshot.manifest.deleted);
  const omitted = removals.find(path => !deleted.has(path));
  if (omitted) return { blocked: `${shown(omitted)} is missing from the snapshot without an explicit deletion` };
  const loose = writes.filter(path => !snapshot.index.has(path));
  if (loose.length) {
    const ignored = gitList(ctx, mine.root, ["check-ignore", "-z", "--no-index", "--stdin"], { input: bytes(loose.join("\0") + "\0"), soft: true });
    if (ignored?.length) return { blocked: `${shown(ignored[0])} is ignored by this checkout` };
  }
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
function conflict(ctx, repo, side, mine, manifest, local) {
  if (mine.held) return "this checkout has commits that are never carried, so the two cannot be compared";
  if (manifest.branch) {
    const wanted = manifest.branch.normalize("NFC").toLowerCase();
    const names = gitText(ctx, repo.root, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"], isolated).split("\n");
    const clash = names.find(name => {
      const other = name.normalize("NFC").toLowerCase();
      return name !== manifest.branch && (other === wanted || other.startsWith(wanted + "/") || wanted.startsWith(other + "/"));
    });
    if (clash) return `branch ${manifest.branch} cannot coexist with ${clash} here`;
  }
  const moves = manifest.branch !== mine.branch;
  if (moves && local && (!manifest.head || !isAncestor(ctx, side.dir, local, manifest.head, isolated))) return `branch ${manifest.branch} here has commits the snapshot does not`;
  if (moves && local) {
    const used = gitText(ctx, repo.root, ["worktree", "list", "--porcelain"], isolated).split("\n").includes(`branch refs/heads/${manifest.branch}`);
    if (used) return `branch ${manifest.branch} is open in another worktree here`;
  }
  // The other machine started from exactly this state, so its snapshot already contains it.
  if (manifest.lineage.includes(mine.id)) return "";
  if (mine.dirty) return "this checkout has its own uncommitted changes";
  if (mine.realHead && (!moves || !mine.branch) && (!manifest.head || !isAncestor(ctx, side.dir, mine.realHead, manifest.head, isolated))) {
    return "this checkout and the snapshot have different commits";
  }
  if (mine.realHead && !manifest.head) return "this checkout and the snapshot have different commits";
  return "";
}

const stampOf = manifest => `${manifest.time.replace(/\.\d+/, "").replace(/[-:Z]/g, "").replace("T", "-")}-${manifest.id.slice(0, 6)}`;

// A parked commit must never be advertised by git push --all.
function parkBranch(ctx, side, name, commit) {
  for (const suffix of ["", "-2", "-3"]) {
    const candidate = "refs/trantor/" + name + suffix;
    const old = gitText(ctx, side.dir, ["rev-parse", "--verify", "-q", candidate], { ...isolated, soft: true });
    if (old && isAncestor(ctx, side.dir, commit, old, isolated)) return candidate;
    if (!old) { sideText(ctx, side, ["update-ref", candidate, commit, "0".repeat(commit.length)]); return candidate; }
  }
  throw new CarryStop("error", `could not create the branch ${name}`);
}

function restoreBranches(ctx, repo, side, manifest, stamp) {
  const created = [], parked = [];
  const local = new Map(gitText(ctx, repo.root, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"], isolated).split("\n").filter(Boolean).map(line => [line.slice(line.indexOf(" ") + 1), line.split(" ")[0]]));
  for (const [at, { name, sha }] of manifest.branches.entries()) {
    if (name === manifest.branch) continue;
    const old = local.get(name);
    if (old && isAncestor(ctx, repo.root, sha, old, isolated)) continue;
    const branch = parkBranch(ctx, side, `carry/${manifest.machine}/${stamp}-branch-${at}-${refPart(name)}`, sha);
    if (old) parked.push({ branch, from: name });
    else created.push({ branch, from: name });
  }
  for (const [at, row] of manifest.worktrees.entries()) {
    parked.push({ branch: parkBranch(ctx, side, `carry/${manifest.machine}/${stamp}-edits-${refPart(row.branch ?? row.name)}-${at + 1}`, row.workCommit), from: row.branch ?? row.name, edits: true });
  }
  return { created, parked };
}

/**
 * Restores a checked snapshot. `mine` is what is here now, `reread` reads it again afterwards.
 * Returns { outcome: "restored" | "already" | "branched", ... }.
 */
export function applySnapshot(ctx, side, repo, snapshot, { fresh, read, onApply }) {
  const { manifest } = snapshot;
  const shallow = settleShallow(ctx, side, repo, fresh);
  const stamp = stampOf(manifest);
  const incoming = parkBranch(ctx, side, `carry/${manifest.machine}/${stamp}`, manifest.workCommit);
  ctx.incoming = { store: side.dir, ref: incoming };
  // Private refs must keep their objects even if the owner's checkout moves or prunes history.
  sideText(ctx, side, ["repack", "-a", "-d"]);
  const matches = state => state.head === manifest.head && !state.held && state.branch === manifest.branch && state.index === manifest.index && state.work === manifest.work;
  let held = new Set();
  const carriedMatch = state => {
    if (!held.size) return matches(state);
    if (state.head !== manifest.head || state.branch !== manifest.branch || state.held) return false;
    const equal = (a, b) => {
      const left = treeEntries(ctx, side, a), right = treeEntries(ctx, side, b);
      return [...new Set([...left.keys(), ...right.keys()])].every(path => held.has(path) ||
        (left.get(path)?.oid === right.get(path)?.oid && left.get(path)?.mode === right.get(path)?.mode));
    };
    return equal(state.work, manifest.work) && equal(state.index, manifest.index);
  };
  const first = (() => {
    const mine = read(false);
    const index = side.tmp("index");
    try {
      const attrEnv = { GIT_INDEX_FILE: index, GIT_OBJECT_DIRECTORY: join(side.dir, "objects") };
      git(ctx, repo.root, ["read-tree", manifest.work], { ...isolated, env: attrEnv });
      const paths = [...new Set([...snapshot.work.keys(), ...mine.tracked.keys()])];
      const attrs = attributes(ctx, repo.root, paths, attrEnv, true);
      git(ctx, repo.root, ["read-tree", manifest.index], { ...isolated, env: attrEnv });
      const localAttrs = attributes(ctx, repo.root, paths);
      held = new Set(paths.filter(path => filtered(attrs.get(path)) || filtered(localAttrs.get(path))));
      for (const path of held) ctx.omitted ??= [], ctx.omitted.push(`${shown(path)}: its filter or working tree encoding stays here`);
      if (mine.heldStaged && !mine.held && [...mine.skippedPaths].some(path => !held.has(path))) {
        return { outcome: "branched", reason: "this checkout has staged content held back from carry. It remains staged" };
      }
      if (carriedMatch(mine)) return { outcome: "already" };
      const clean = manifest.work === manifest.index && (!manifest.head || manifest.index === sideText(ctx, side, ["rev-parse", `${manifest.head}^{tree}`]));
      if (clean && !manifest.lineage.includes(mine.id) && manifest.head && mine.realHead && isAncestor(ctx, side.dir, manifest.head, mine.realHead, isolated)) return { outcome: "already" };
      const ignoreCase = gitText(ctx, repo.root, ["config", "--type=bool", "--default=false", "core.ignoreCase"]) === "true";
      const clash = ignoreCase ? caseClash(snapshot.work) : null;
      const old = manifest.branch === mine.branch ? mine.realHead : manifest.branch &&
        gitText(ctx, repo.root, ["rev-parse", "--verify", "-q", `refs/heads/${manifest.branch}^{commit}`], { ...isolated, soft: true });
      let reason = clash ? `${shown(clash[0])} and ${shown(clash[1])} are the same name on this disk` : conflict(ctx, repo, side, mine, manifest, old);
      const plan = reason ? null : planFiles(ctx, mine, treeEntries(ctx, side, mine.work), snapshot, ignoreCase, held);
      reason ||= plan?.blocked ?? "";
      if (reason) return { outcome: "branched", reason };
      plan.held = held;
      plan.attrs = attrs;
      plan.auto = gitText(ctx, repo.root, ["config", "--default=false", "core.autocrlf"]);
      plan.eol = gitText(ctx, repo.root, ["config", "--default=native", "core.eol"]);
      const keep = [...held].filter(path => mine.tracked.has(path));
      if (keep.length) git(ctx, repo.root, ["update-index", "--replace", "-z", "--index-info"], {
        ...isolated, env: { GIT_INDEX_FILE: index }, input: bytes(keep.map(path => {
          const entry = mine.tracked.get(path); return `${entry.mode} ${entry.oid}\t${path}\0`;
        }).join("")),
      });
      const flags = [...manifest.flags, ...mine.flags, ...[...held].map(path => ({path, tag: 'S'})),
        ...[...snapshot.index.keys()].filter(nameReason).map(path => ({path, tag: 'S'}))].filter(entry => snapshot.index.has(entry.path) || mine.tracked.has(entry.path));
      for (const [option, test] of [["--skip-worktree", /s/i], ["--assume-unchanged", /[a-z]/]]) {
        const paths = flags.filter(entry => test.test(entry.tag)).map(entry => entry.path);
        if (paths.length) git(ctx, repo.root, ["update-index", option, "-z", "--stdin"], {
          ...isolated, env: { GIT_INDEX_FILE: index }, input: bytes(paths.join("\0") + "\0"),
        });
      }
      if (shallow) writeShallow(repo.common, shallow);
      importObjects(ctx, side, repo, [manifest.head, manifest.index].filter(Boolean));
      transact(ctx, side, mine, snapshot, plan, index, onApply, old);
      return { outcome: "restored" };
    } finally { rmSync(index, { force: true }); }
  })();
  if (first.outcome === "restored" && !carriedMatch(read(false))) throw new CarryStop("decision", "the restored files changed after installation; check the listed backup");
  const { created, parked } = restoreBranches(ctx, repo, side, manifest, stamp);
  if (first.outcome === "branched") first.branch = parkBranch(ctx, side, `carry/${manifest.machine}/${stamp}`, manifest.workCommit);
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
