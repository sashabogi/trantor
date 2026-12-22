// #17754: reads a checkout into two trees (staged, and on disk) without writing anything into it.
import { createHash } from "node:crypto";
import { closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readlinkSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { CarryStop, bytes, git, gitList, gitText, onDisk, parseRaw, readBlobs, shown, writeBlob } from "./git.mjs";
import { attributes, filtered, toGit } from "./attributes.mjs";
import { contentReason, nameReason, safePath, safeText, sizeReason } from "./policy.mjs";

const GITLINK = "160000", GONE = "000000";

/** What keeps git busy in this checkout, in plain words, or "". */
export function busyReason(gitDir, { ours = false } = {}) {
  const signs = [["rebase-merge", "a rebase"], ["rebase-apply", "a rebase"], ["MERGE_HEAD", "a merge"], ["CHERRY_PICK_HEAD", "a cherry-pick"],
    ["REVERT_HEAD", "a revert"], ["BISECT_LOG", "a bisect"]];
  const found = signs.find(([name]) => existsSync(join(gitDir, name)));
  if (found) return `${found[1]} is in progress`;
  if ((!ours && existsSync(join(gitDir, "index.lock"))) || existsSync(join(gitDir, "HEAD.lock"))) return "another git command is running";
  return "";
}

/** Finds commits that are only on this machine, and which of them hold something that must not travel. */
export function scanCommits(ctx, repo, tips, shared) {
  const known = shared.filter(Boolean);
  const present = known.length ? gitText(ctx, repo.root, ["cat-file", "--batch-check"], { input: `${known.join("\n")}\n` })
    .split("\n").filter(line => line.includes(" commit ")).map(line => `^${line.split(" ")[0]}`) : [];
  const local = not => tips.length ? gitText(ctx, repo.root, ["rev-list", "--parents", "--topo-order", "--reverse", "--stdin", "--not", "--remotes"],
    { input: `${[...tips, ...not].join("\n")}\n` }).split("\n").filter(Boolean).map(line => line.split(" ")) : [];
  const parents = new Map(local([]).map(([sha, ...rest]) => [sha, rest]));
  // Commits already on the carry remote were checked before they went there.
  const unchecked = present.length ? local(present).map(([sha]) => sha) : [...parents.keys()];
  const why = new Map();
  if (!unchecked.length) return { parents, tainted: new Set(), why };
  const input = `${unchecked.join("\n")}\n`;
  const mark = (commit, path, reason) => { if (!why.has(commit)) why.set(commit, { path: shown(path), reason }); };
  const byBlob = new Map();
  for (const row of parseRaw(gitList(ctx, repo.root, ["diff-tree", "--stdin", "--root", "--always", "-r", "-c", "--raw", "-z", "--no-renames", "--no-abbrev"], { input }))) {
    if (row.mode === GONE) continue;
    const reason = nameReason(row.path);
    if (reason) mark(row.commit, row.path, reason);
    else if (row.mode !== GITLINK) byBlob.set(row.oid, [...(byBlob.get(row.oid) ?? []), row]);
  }
  const judge = (oid, test) => { for (const row of byBlob.get(oid)) { const reason = test(row.path); if (reason) mark(row.commit, row.path, reason); } };
  readBlobs(ctx, repo.root, [...byBlob.keys()], { maxBytes: ctx.maxFile,
    onBlob: (oid, data) => judge(oid, path => contentReason(path, data)), onLarge: (oid, size) => judge(oid, () => sizeReason(size, ctx.maxFile)) });
  for (const message of gitList(ctx, repo.root, ["log", "--stdin", "--no-walk=unsorted", "-z", "--format=%H%n%an%n%ae%n%B"], { input })) {
    const text = message.replace(/^\n/, "");
    const reason = contentReason("", bytes(text.slice(text.indexOf("\n"))));
    if (reason) mark(text.slice(0, text.indexOf("\n")), "its commit message", reason);
  }
  const tainted = new Set();
  for (const [sha, from] of parents) if (why.has(sha) || from.some(parent => tainted.has(parent))) tainted.add(sha);
  return { parents, tainted, why };
}

/** The newest commit in this history that may travel, and what stopped the ones above it. */
export function clearCommit(scan, tip) {
  let sha = tip, held = 0, why = null;
  while (sha && scan.tainted.has(sha)) {
    held++;
    why = scan.why.get(sha) ?? why;
    sha = scan.parents.get(sha)[0] ?? null;
  }
  why ??= held ? [...scan.why.values()][0] : null;
  return { sha: sha || null, held, why };
}

const stamp = info => [info.mtimeNs, info.ctimeNs, info.size, info.ino, info.mode].join(":");
const RACY_NS = 2_000_000_000n;

/** Reads one changed file into the store: { mode, oid }, { reason }, or null when it is gone. */
function readEntry(ctx, side, root, path, { fileMode, indexMode, cache, budget, attr, auto }) {
  if (!safePath(path)) return { reason: "git cannot store that name" };
  const target = onDisk(root, path);
  let info;
  try { info = lstatSync(target, { bigint: true }); } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    return { reason: "it could not be read" };
  }
  if (info.isDirectory()) return null;
  const named = nameReason(path);
  if (named) return { reason: named };
  if (info.isSymbolicLink()) {
    const link = readlinkSync(target, { encoding: "buffer" });
    const reason = contentReason(path, link);
    return reason ? { reason } : { mode: "120000", oid: writeBlob(side, link) };
  }
  if (!info.isFile()) return { reason: "it is not a regular file" };
  if (info.size > BigInt(ctx.maxFile)) return { reason: sizeReason(Number(info.size), ctx.maxFile) };
  const mode = !fileMode ? (indexMode === "100755" ? "100755" : "100644") : (info.mode & 0o100n ? "100755" : "100644");
  const key = stamp(info) + JSON.stringify([attr, auto]);
  const seen = cache.old[path];
  if (seen?.[0] === key && (seen[2] || existsSync(join(side.dir, "objects", seen[1].slice(0, 2), seen[1].slice(2))))) {
    cache.next[path] = seen;
    return seen[2] ? { reason: seen[2] } : { mode, oid: seen[1] };
  }
  if (Number(info.size) > budget.left) return { reason: "the changed files together are over the snapshot limit" };
  budget.left -= Number(info.size);
  let data;
  try {
    const handle = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const open = fstatSync(handle);
      if (!open.isFile() || open.size > ctx.maxFile) return { reason: "it changed while it was being read" };
      data = readFileSync(handle);
    } finally { closeSync(handle); }
  } catch (error) { return error.code === "ENOENT" ? null : { reason: "it could not be read" }; }
  const reason = contentReason(path, data);
  const oid = reason ? "" : writeBlob(side, toGit(data, attr, auto));
  // A file written moments ago can change again under the same timestamp, so it is read again next time.
  if (BigInt(Date.now()) * 1_000_000n - info.mtimeNs > RACY_NS) cache.next[path] = [key, oid, reason];
  return reason ? { reason } : { mode, oid };
}

const signature = path => { try { const info = statSync(path, { bigint: true }); return `${info.mtimeNs}:${info.size}:${info.ino}`; } catch { return "none"; } };
const headOf = (ctx, root) => ({
  sha: gitText(ctx, root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { soft: true }) || null,
  ref: gitText(ctx, root, ["symbolic-ref", "-q", "HEAD"], { soft: true }) || "",
});

/** The state id is the same on any machine that holds the same work. */
export const stateId = state => createHash("sha256").update([state.head ?? "", state.branch ?? "", state.index, state.work].join("\n")).digest("hex").slice(0, 24);

function readOnce(ctx, side, repo, root, scan, { cache, ours, siblings }) {
  const gitDir = gitText(ctx, root, ["rev-parse", "--absolute-git-dir"]);
  const busy = busyReason(gitDir, { ours });
  if (busy) throw new CarryStop("skip", `${busy}, so this checkout was left for the next run`);
  const at = headOf(ctx, root), before = signature(join(gitDir, "index"));
  const indexBytes = before === "none" ? null : readFileSync(join(gitDir, "index"));
  const clear = clearCommit(scan, at.sha);
  const temp = side.tmp("index");
  const env = { GIT_INDEX_FILE: temp, GIT_OBJECT_DIRECTORY: join(side.dir, "objects") };
  const run = (args, options = {}) => git(ctx, root, args, { ...options, env });
  const list = (args, options = {}) => gitList(ctx, root, args, { ...options, env });
  try {
    if (before !== "none") {
      copyFileSync(join(gitDir, "index"), temp);
      // Git trusts file times older than the index, so the copy must not look newer than the original.
      const when = Math.floor(statSync(join(gitDir, "index")).mtimeMs / 1000);
      utimesSync(temp, when, when);
    }
    const tracked = new Map(), odd = [], flags = [], submodules = [];
    for (const line of list(["ls-files", "-v", "-s", "-z"])) {
      const [, tag, mode, oid, stage, path] = /^(.) (\d+) ([0-9a-f]+) (\d)\t([^]*)$/.exec(line);
      if (stage !== "0") throw new CarryStop("skip", "it has unresolved conflicts, so this checkout was left for the next run");
      tracked.set(path, { mode, oid });
      if (mode === GITLINK) submodules.push({ path, oid });
      else if (tag === "S" || tag !== tag.toUpperCase()) {
        odd.push(path);
        flags.push({ path, tag });
      }
    }
    run(["update-index", "-q", "--refresh", "--ignore-submodules"], { soft: true });
    const skipped = new Map();
    const base = clear.sha ?? gitText(ctx, root, ["hash-object", "-t", "tree", "--stdin"], { input: "" });
    const staged = parseRaw(list(["diff-index", "--cached", "--raw", "-z", "--no-renames", "--no-abbrev", base]));
    const unstaged = parseRaw(list(["diff-files", "--raw", "-z", "--no-renames", "--no-abbrev", "--ignore-submodules=dirty"])).filter(row => row.mode !== GITLINK && tracked.get(row.path)?.mode !== GITLINK);
    const untracked = list(["ls-files", "-o", "--exclude-standard", "-z"]);
    const paths = [...new Set([...staged.map(row => row.path), ...unstaged.map(row => row.path), ...odd, ...untracked])];
    const attrs = attributes(ctx, root, [...new Set([...tracked.keys(), ...paths])], env);
    const filters = new Set([...attrs].filter(([, attr]) => filtered(attr)).map(([path]) => path));
    for (const path of filters) skipped.set(path, "its filter or working tree encoding stays on this machine");
    const undo = [], byBlob = new Map();
    const drop = (path, reason) => { skipped.set(path, reason); undo.push(path); };
    for (const row of staged) {
      if (row.mode === GONE) continue;
      const reason = nameReason(row.path);
      if (reason) drop(row.path, reason);
      else if (row.mode !== GITLINK) byBlob.set(row.oid, [...(byBlob.get(row.oid) ?? []), row.path]);
    }
    const judge = (oid, test) => { for (const path of byBlob.get(oid)) { const reason = test(path); if (reason) drop(path, reason); } };
    const stagedReason = (path, data) => filters.has(path) ? "its staged bytes require a filter and stay here" : contentReason(path, data);
    readBlobs(ctx, root, [...byBlob.keys()], { env, maxBytes: ctx.maxFile,
      onBlob: (oid, data) => judge(oid, path => stagedReason(path, data)), onLarge: (oid, size) => judge(oid, () => sizeReason(size, ctx.maxFile)) });
    const zero = "0".repeat(side.format === "sha256" ? 64 : 40);
    const line = (path, entry) => entry ? `${entry.mode} ${entry.oid}\t${path}\0` : `0 ${zero}\t${path}\0`;
    const stage = rows => {
      const sorted = [...rows.filter(row => !row[1]), ...rows.filter(row => row[1])];
      if (sorted.length) run(["update-index", "--replace", "-z", "--index-info"], { input: bytes(sorted.map(([path, entry]) => line(path, entry)).join("")) });
    };
    if (undo.length) {
      const original = new Map();
      if (clear.sha) for (const row of list(["ls-tree", "-r", "-z", "--full-tree", clear.sha])) {
        const [meta, path] = [row.slice(0, row.indexOf("\t")), row.slice(row.indexOf("\t") + 1)];
        const [mode, , oid] = meta.split(" ");
        original.set(path, { mode, oid });
      }
      stage(undo.map(path => [path, original.get(path) ?? null]));
    }
    const index = run(["write-tree"]).toString().trim();
    const fileMode = gitText(ctx, root, ["config", "--type=bool", "--default=true", "core.fileMode"]) !== "false";
    const auto = gitText(ctx, root, ["config", "--default=false", "core.autocrlf"]);
    const changes = [], budget = { left: ctx.maxTotal };
    let edits = 0, added = 0;
    for (const [path, isNew] of [...unstaged.map(row => [row.path, false]), ...odd.map(path => [path, false]), ...untracked.map(path => [path, true])]) {
      if (path.endsWith("/")) {
        if (!siblings.has(join(root, shown(path)).replace(/\/$/, ""))) skipped.set(path, "it is a separate git repository");
        continue;
      }
      if (filters.has(path)) {
        if (!skipped.has(path)) skipped.set(path, "its working bytes require a clean filter and stay on this machine");
        continue;
      }
      const entry = readEntry(ctx, side, root, path, { fileMode, indexMode: tracked.get(path)?.mode, cache, budget, attr: attrs.get(path), auto });
      if (entry?.reason) { skipped.set(path, entry.reason); continue; }
      if (!entry && (isNew || odd.includes(path))) continue;
      const old = tracked.get(path);
      if (entry && old?.oid === entry.oid && old.mode === entry.mode && !undo.includes(path)) continue;
      changes.push([path, entry]);
      if (isNew) added++; else edits++;
    }
    stage(changes);
    const work = run(["write-tree"]).toString().trim();
    const after = headOf(ctx, root);
    if (after.sha !== at.sha || after.ref !== at.ref || signature(join(gitDir, "index")) !== before) return null;
    const headTree = gitText(ctx, root, ["rev-parse", clear.sha ? `${clear.sha}^{tree}` : base]);
    return {
      root, gitDir, indexBytes, heldStaged: undo.length, flags, head: clear.sha, realHead: at.sha, held: clear.held, heldWhy: clear.why, branch: at.ref.startsWith("refs/heads/") ? at.ref.slice(11) : null,
      headTree, index, work, dirty: index !== headTree || work !== index, tracked,
      counts: { staged: staged.length - undo.length, unstaged: edits, untracked: added },
      skipped: [...skipped].map(([path, reason]) => ({ path: shown(path), reason })), skippedPaths: new Set(skipped.keys()),
      submodules: submodules.filter(({ path }) => !nameReason(path)).slice(0, 200).map(({ path, oid }) => ({ path: shown(path), commit: oid,
        checkedOut: existsSync(join(root, shown(path), ".git")) ? gitText(ctx, join(root, shown(path)), ["rev-parse", "HEAD"], { soft: true }) : null })),
    };
  } finally { rmSync(temp, { force: true }); rmSync(`${temp}.lock`, { force: true }); }
}

/** Reads a checkout, trying again when the user commits or stages something halfway. */
export function readCheckout(ctx, side, repo, root, scan, { cache = { old: {}, next: {} }, ours = false } = {}) {
  const siblings = new Set([repo.root, ...repo.worktrees]);
  for (let attempt = 0; attempt < 3; attempt++) {
    const state = readOnce(ctx, side, repo, root, scan, { cache, ours, siblings });
    if (state) return state;
  }
  throw new CarryStop("skip", "git was busy in this checkout the whole time, so it was left for the next run");
}

// Only deliberate removals can displace a file on the receiving machine.
export function deletions(ctx, side, mine, previous, base) {
  const candidates = new Set(previous.deleted ?? []);
  const source = { isolated: true };
  if (mine.head) {
    const commits = gitText(ctx, side.dir, ["rev-list", mine.head], source);
    if (commits) for (const row of parseRaw(gitList(ctx, side.dir,
      ["diff-tree", "--stdin", "--root", "--always", "-r", "--raw", "-z", "--no-renames", "--no-abbrev", "--diff-filter=D"],
      { ...source, input: commits + "\n" }))) candidates.add(row.path);
  }
  for (const tree of new Set([mine.head, mine.index, previous.work, base].filter(Boolean))) {
    if (tree === mine.work || !gitText(ctx, side.dir, ["rev-parse", "--verify", "-q", tree + "^{tree}"], { ...source, soft: true })) continue;
    for (const path of gitList(ctx, side.dir, ["diff-tree", "--no-renames", "--diff-filter=D", "-r", "-z", "--name-only", tree, mine.work], source)) candidates.add(path);
  }
  const absent = path => {
    if (!safePath(path) || nameReason(path) || mine.skippedPaths.has(path)) return false;
    try {
      const parts = path.split("/");
      for (let i = 1; i < parts.length; i++) {
        const above = lstatSync(onDisk(mine.root, parts.slice(0, i).join("/")));
        if (!above.isDirectory()) return !above.isSymbolicLink();
      }
      return lstatSync(onDisk(mine.root, path)).isDirectory();
    } catch (error) { return error.code === "ENOENT" || error.code === "ENOTDIR"; }
  };
  return [...candidates].filter(absent).sort();
}

export function omissions(ctx, mine) {
  const notes = [];
  const count = ref => gitText(ctx, mine.root, ["for-each-ref", "--format=%(objectname)", ref]).split("\n").filter(Boolean).length;
  if (count("refs/stash")) notes.push("Stashes stay on this machine");
  const tags = count("refs/tags");
  if (tags) notes.push(`${tags} tag(s) stay on this machine`);
  const ignored = gitList(ctx, mine.root, ["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]);
  if (ignored.length) notes.push(`Ignored files and folders stay here: ${ignored.map(path => safeText(shown(path))).join(", ")}`);
  for (const entry of mine.submodules) {
    if (entry.checkedOut && gitText(ctx, join(mine.root, entry.path), ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=all"])) {
      notes.push(`Dirty submodule ${entry.path} stays on this machine. Only its recorded commit travels`);
    }
  }
  if (mine.heldStaged) notes.push(`${mine.heldStaged} staged file(s) held back. The staged versions stay here`);
  return notes;
}
