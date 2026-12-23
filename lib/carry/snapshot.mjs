// #17754: reads a checkout into two trees (staged, and on disk) without writing anything into it.
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, readFileSync, readdirSync, rmSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { CarryStop, bytes, git, gitList, gitText, onDisk, parseRaw, readBlobs, shown } from "./git.mjs";
import { contentReason, nameReason, safePath, safeText, sizeReason } from "./policy.mjs";
const GITLINK = "160000", GONE = "000000";
export function busyReason(gitDir, { ours = false, refCheck = false } = {}) {
  const signs = [["rebase-merge", "a rebase"], ["rebase-apply", "a rebase"], ["MERGE_HEAD", "a merge"], ["CHERRY_PICK_HEAD",
    "a cherry-pick"],
  ["REVERT_HEAD", "a revert"], ["BISECT_LOG", "a bisect"]];
  const found = signs.find(([name]) => existsSync(join(gitDir, name)));
  if (found) return `${found[1]} is in progress`;
  const locks = [];
  if (!ours) locks.push(join(gitDir, "index.lock"));
  if (!ours || refCheck) {
    locks.push(join(gitDir, "HEAD.lock"));
    const refs = join(gitDir, "refs");
    if (existsSync(refs)) locks.push(...readdirSync(refs, {recursive: true})
      .filter(name => name.endsWith(".lock")).map(name => join(refs, name)));
  }
  const lock = locks.find(path => existsSync(path));
  if (lock) return `another git command is running or left lock ${lock}; check with git --git-dir=${gitDir} status`;
  return "";
}
export function scanCommits(ctx, repo, tips, shared) {
  const known = shared.filter(Boolean), present = known.length ? gitText(ctx, repo.root, ["cat-file", "--batch-check"], { input:
    `${known.join("\n")}\n` })
    .split("\n").filter(line => line.includes(" commit ")).map(line => `^${line.split(" ")[0]}`) : [];
  const local = not => tips.length ? gitText(ctx, repo.root, ["rev-list", "--parents", "--topo-order", "--reverse", "--stdin", "--not",
    "--remotes"],
  { input: `${[...tips, ...not].join("\n")}\n` }).split("\n").filter(Boolean).map(line => line.split(" ")) : [];
  const parents = new Map(local([]).map(([sha, ...rest]) => [sha, rest])), unchecked = present.length ? local(present).map(([sha]) => sha) :
      [...parents.keys()], why = new Map();
  if (!unchecked.length) return { parents, tainted: new Set(), why };
  const input = `${unchecked.join("\n")}\n`, mark = (commit, path, reason) => { if (!why.has(commit)) why.set(commit, { path: shown(path),
      reason }); }, byBlob = new Map();
  for (const row of parseRaw(gitList(ctx, repo.root, ["diff-tree", "--stdin", "--root", "--always", "-r", "-c", "--raw", "-z",
    "--no-renames", "--no-abbrev"], { input }))) {
    if (row.mode === GONE) continue;
    const reason = nameReason(row.path);
    if (reason) mark(row.commit, row.path, reason);
    else if (row.mode !== GITLINK) byBlob.set(row.oid, [...(byBlob.get(row.oid) ?? []), row]);
  }
  const judge = (oid, test) => { for (const row of byBlob.get(oid)) {
    const reason = test(row.path);
    if (reason) mark(row.commit, row.path, reason);
  } };
  readBlobs(ctx, repo.root, [...byBlob.keys()], { maxBytes: ctx.maxFile,
    onBlob: (oid, data) => judge(oid, path => (contentReason(path, data) || (data.toString().startsWith(
      "version https://git-lfs.github.com/spec/v1") ? "LFS filter object is unverified and stays here" : ""))), onLarge: (oid, size) =>
      judge(oid, () => sizeReason(size, ctx.maxFile)) });
  for (const message of gitList(ctx, repo.root, ["log", "--stdin", "--no-walk=unsorted", "-z", "--format=%H%n%an%n%ae%n%B"], { input })) {
    const text = message.replace(/^\n/, ""), reason = contentReason("", bytes(text.slice(text.indexOf("\n"))));
    if (reason) mark(text.slice(0, text.indexOf("\n")), "its commit message", reason);
  }
  const tainted = new Set();
  for (const [sha, from] of parents) if (why.has(sha) || from.some(parent => tainted.has(parent))) tainted.add(sha);
  return { parents, tainted, why };
}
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
export const stateId = state => createHash("sha256").update([state.head ?? "", state.branch ?? "", state.index, state.work].join(
  "\n")).digest("hex").slice(0, 24);
function nestedRepos(root, ignored, prefix = "") {
  return readdirSync(join(root, prefix), {withFileTypes: true}).flatMap(entry => {
    if (!entry.isDirectory() || entry.name === ".git") return [];
    const path = prefix + entry.name + "/";
    if (ignored.some(name => name.endsWith("/") && Buffer.from(path).toString("latin1").startsWith(name))) return [];
    return existsSync(join(root, path, ".git")) ? [path] : nestedRepos(root, ignored, path);
  });
}

function holdTree(ctx, root, tree, { local, entries, skipped, env, baseEntries, zero, run }) {
  if (local) return;
  const rows = entries(tree), blobs = new Map();
  for (const [path, entry] of rows) {
    const reason = nameReason(path);
    if (reason) skipped.set(path, reason);
    else if (!entry.startsWith("160000 ")) blobs.set(entry.split(" ")[1], [...(blobs.get(entry.split(" ")[1]) ?? []), path]);
  }
  readBlobs(ctx, root, [...blobs.keys()], { env, maxBytes: ctx.maxFile,
    onBlob: (oid, data) => { for (const path of blobs.get(oid)) {
      const reason = contentReason(path, data) || (data.toString().startsWith("version https://git-lfs.github.com/spec/v1") ?
        "LFS object availability is unverified; stays here" : "");
      if (reason) skipped.set(path, reason);
    } }, onLarge: (oid, size) => { for (const path of blobs.get(oid)) skipped.set(path, sizeReason(size, ctx.maxFile)); } });
  const lines = [...skipped.keys()].filter(path => path !== "." && !path.endsWith("/")).map(path => `${baseEntries.get(
    path) ?? `0 ${zero}`}\t${path}\0`);
  if (lines.length) run(["update-index", "--replace", "-z", "--index-info"], { input: bytes(lines.join("")) });
}

function checkFiles(ctx, root, { local, list, run, skipped }) {
  const untracked = local ? [] : list(["ls-files", "-o", "--exclude-standard", "-z"]);
  let untrackedBytes = 0;
  const tooMany = untracked.length > 5000 || untracked.some(path => {
    try { untrackedBytes += lstatSync(onDisk(root, path)).size; } catch { /* disappeared */ }
    return untrackedBytes > 200 * 1024 * 1024;
  });
  if (tooMany) {
    for (const folder of new Set(untracked.map(path => path.includes("/") ? path.split("/")[0] + "/" : "."))) {
      skipped.set(folder, "untracked files stay here: more than 5,000 files or 200 MB");
    }
  }
  if (!local) {
    const candidates = [...new Set(list(["ls-files", "-m", ...(tooMany ? [] : ["-o"]), "--exclude-standard", "-z"]))];
    const attrs = candidates.length ? run(["check-attr", "-z", "--stdin", "filter"], { input: bytes(candidates.join(
        "\0") + "\0") }).toString("latin1").split("\0") : [], filters = new Map();
    for (let i = 0; i + 2 < attrs.length; i += 3) filters.set(attrs[i], attrs[i + 2]);
    let budget = ctx.maxTotal;
    for (const path of candidates) {
      let reason = nameReason(path);
      try {
        const info = lstatSync(onDisk(root, path)), filter = filters.get(path);
        if (filter === "lfs") reason ||= "LFS filter object is unverified and stays here";
        if (info.isFile()) {
          reason ||= info.size > Math.min(ctx.maxFile, budget) ? sizeReason(info.size, Math.min(ctx.maxFile, budget)) : "";
          budget -= info.size;
          if (!reason && (!filter || ["unspecified", "unset"].includes(filter))) reason = contentReason(path, readFileSync(onDisk(root,
            path)));
        }
      } catch (error) { if (!["ENOENT", "ENOTDIR"].includes(error.code)) throw error; }
      if (reason) skipped.set(path, reason);
    }
  }
  return tooMany;
}

function rawTree(root, work, { entries, local, skipped, text, run }) {
  const rawPaths = [...entries(work)].filter(([path, entry]) => (local || !skipped.has(path)) && entry.startsWith("100") && (() => { try {
    return lstatSync(Buffer.concat([Buffer.from(root + "/"), bytes(path)])).isFile(); } catch {
    return false; } })());
  const quoted = path => '"' + [...Buffer.concat([Buffer.from(root + "/"), bytes(path)])].map(n => n >= 32 && n < 127 && n !== 34 &&
    n !== 92 ? String.fromCharCode(n) : "\\" + n.toString(8).padStart(3, "0")).join("") + '"';
  if (rawPaths.length) {
    const rawIds = text(["hash-object", "-w", "--no-filters", "--stdin-paths"], { input: rawPaths.map(([path]) => quoted(path)).join(
      "\n") + "\n" }).split("\n");
    run(["update-index", "-z", "--index-info"], { input: bytes(rawPaths.map(([path, entry], i) => `${entry.split(" ")[0]} ${rawIds[
      i]}\t${path}\0`).join("")) });
  }
  return text(["write-tree"]);
}

export function readCheckout(ctx, side, repo, root, scan, { ours = false, local = false } = {}) {
  const gitDir = gitText(ctx, root, ["rev-parse", "--absolute-git-dir"]), busy = busyReason(gitDir, { ours });
  if (busy) throw new CarryStop("skip", busy);
  const head = gitText(ctx, root, ["rev-parse", "--verify", "HEAD"], { soft: true }), branch = gitText(ctx, root, ["symbolic-ref",
    "--short", "-q", "HEAD"], { soft: true });
  const clear = local ? { sha: head, held: 0 } : clearCommit(scan, head), temp = side.tmp("index"), original = join(gitDir, "index");
  const indexBytes = existsSync(original) ? readFileSync(original) : null, env = { GIT_INDEX_FILE: temp, GIT_OBJECT_DIRECTORY: join(
    side.dir, "objects") };
  const run = (args, options = {}) => git(ctx, root, args, { ...options, env }), text = (args, options) => run(args, options)?.toString(
  ).trim();
  const list = args => run(args).toString("latin1").split("\0").filter(Boolean), skipped = new Map(), zero = "0".repeat(
    side.format === "sha256" ? 64 : 40);
  try {
    if (indexBytes) {
      copyFileSync(original, temp);
      const t = statSync(original).mtime;
      utimesSync(temp, t, t);
    }
    else run(["read-tree", "--empty"]);
    const tracked = list(["ls-files", "--stage", "-z"]);
    const submodules = tracked.filter(line => line.startsWith("160000 ")).map(line => ({ path: shown(line.slice(line.indexOf("\t") + 1)),
      commit: line.split(" ")[1], checkedOut: null }));
    if (tracked.some(line => !line.split("\t")[0].endsWith(" 0"))) throw new CarryStop("skip", "unresolved conflicts");
    const originalIndex = text(["write-tree"]), base = clear.sha || text(["mktree"], { input: "" });
    const entries = tree => new Map(list(["ls-tree", "-r", "-z", tree]).map(line => [line.slice(line.indexOf("\t") + 1), line.slice(0,
      line.indexOf("\t")).replace(" blob ", " ").replace(" commit ", " ")]));
    const baseEntries = entries(base);
    const hold = tree => holdTree(ctx, root, tree, { local, entries, skipped, env, baseEntries, zero, run });
    hold(originalIndex);
    const index = text(["write-tree"]), nested = nestedRepos(root,
      gitList(ctx, root, ["ls-files", "-oi", "--directory", "--exclude-standard", "-z"]))
      .filter(path => !submodules.some(sub => sub.path + "/" === path))
      .map(path => Buffer.from(path).toString("latin1"));
    for (const path of nested) skipped.set(path, "it is a separate git repository");
    const tooMany = checkFiles(ctx, root, { local, list, run, skipped });
    run(["add", tooMany ? "-u" : "-A", "--", ".", ...[...nested, ...(local || tooMany ? [] : skipped.keys())].map(path =>
      `:(exclude,literal)${shown(path.replace(/\/$/, ""))}`)]);
    hold(text(["write-tree"]));
    const work = text(["write-tree"]);
    const raw = rawTree(root, work, { entries, local, skipped, text, run });
    const hidden = gitList(ctx, root, ["ls-files", "-v", "-z"]).filter(line => /^[a-zS] /.test(line))
      .map(line => ({path: shown(line.slice(2)), reason: "the index flag may hide edits; this file stays here"}));
    if ((gitText(ctx, root, ["rev-parse", "--verify", "HEAD"], { soft: true }) !== head) || (indexBytes && !indexBytes.equals(readFileSync(
      original)))) throw new CarryStop("skip", "git changed while taking the snapshot");
    const headTree = clear.sha ? text(["rev-parse", `${clear.sha}^{tree}`]) : base, count = args => list(args).length;
    return { root, gitDir, indexBytes, head: clear.sha, realHead: head, branch, held: clear.held, heldWhy: clear.why,
      index, work, raw, headTree, dirty: index !== headTree || work !== index, flags: [], tracked: new Map(),
      counts: { staged: count(["diff-tree", "-r", "--name-only", "-z", headTree, index]), unstaged: count(["diff-tree", "-r", "--name-only",
        "-z", index, work]), untracked: 0 },
      skipped: [...skipped].map(([path, reason]) => ({ path: shown(path), reason })).concat(hidden),
      skippedPaths: new Set(skipped.keys()), submodules };
  } finally {
    rmSync(temp, { force: true });
    rmSync(`${temp}.lock`, { force: true });
  }
}
export function omissions(ctx, mine) {
  const notes = [];
  for (const ref of ["refs/stash", "refs/tags"]) if (gitText(ctx, mine.root, ["for-each-ref", "--format=%(refname)", ref])) notes.push(
    `${ref} stay on this machine`);
  const ignored = gitList(ctx, mine.root, ["ls-files", "-oi", "--exclude-standard", "-z"]);
  if (ignored.length) notes.push(`Ignored files stay here: ${ignored.map(path => safeText(shown(path))).join(", ")}`);
  for (const sub of mine.submodules) if (existsSync(join(mine.root, sub.path, ".git")) && gitText(ctx, join(mine.root, sub.path), ["status",
    "--porcelain", "--untracked-files=normal", "--ignore-submodules=all"], { soft: true })) notes.push(
    `Dirty submodule ${sub.path} stays here`);
  return notes;
}
