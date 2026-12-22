// #17754: Git moves working files; carry owns only its journal, private indices and lock.
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CarryStop, bytes, git, gitList, gitText, isAncestor, syncFolder } from "./git.mjs";
import { treeEntries } from "./manifest.mjs";
import { readCheckout, stateId, busyReason } from "./snapshot.mjs";
import { openRepo, openStore, readState, writeState, sideText, sideGit } from "./store.mjs";
const digest = data => createHash("sha256").update(data).digest("hex");
const inode = path => { try { const s = statSync(path, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return null; } };
const overlap = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
const same = (a, b) => a?.oid === b?.oid && a?.mode === b?.mode;
const head = (ctx, root) => gitText(ctx, root, ["rev-parse", "--verify", "HEAD"], { soft: true });
const command = project => `trantor carry recover ${project}`;
const persist = (ctx, project, journal) => writeState(ctx.env, project, { ...readState(ctx.env, project), journal });
function close(ctx, project, j) {
  const lock = join(j.gitDir, "index.lock");
  if (inode(lock) === j.inode) rmSync(lock);
  persist(ctx, project, null);
  for (const path of [j.prepared, j.temp, `${j.temp}.lock`]) if (path) rmSync(path, { force: true });
}
export function prepareFolder(ctx, root, format) {
  mkdirSync(dirname(root), { recursive: true });
  if (existsSync(root)) throw new CarryStop("decision", "the destination is not a checkout; keep its files and choose another folder");
  git(ctx, dirname(root), ["init", "-q", "--template=", `--object-format=${format}`, root]);
}
function snapshot(ctx, side, repo, root) {
  return readCheckout(ctx, side, repo, root, { parents: new Map(), tainted: new Set(), why: new Map() }, { ours: true, local: true });
}
function keep(ctx, side, mine) {
  const ic = sideText(ctx, side, ["commit-tree", mine.index, ...(mine.realHead ? ["-p", mine.realHead] : []), "-m", "carry before index"]);
  const wc = sideText(ctx, side, ["commit-tree", mine.work, "-p", ic, "-m", "carry before files"]);
  const ref = `refs/trantor/before/${Date.now()}-${randomUUID()}`;
  sideText(ctx, side, ["update-ref", ref, wc, "0".repeat(wc.length)]);
  return { ref, commit: wc, index: mine.index, work: mine.work, head: mine.realHead, branch: mine.branch };
}
function ignoredConflict(ctx, root, side, before, after) {
  const old = treeEntries(ctx, side, before), next = treeEntries(ctx, side, after);
  const changed = [...next].filter(([path, row]) => !same(row, old.get(path))).map(([path]) => path);
  return gitList(ctx, root, ["ls-files", "-oi", "--exclude-standard", "-z"]).find(path => changed.some(next => overlap(path, next)));
}
function moveHead(ctx, root, m, old) {
  const ref = m.branch ? `refs/heads/${m.branch}` : "HEAD";
  const current = gitText(ctx, root, ["rev-parse", "--verify", ref], { soft: true });
  if (current && current !== old && current !== m.head) throw new CarryStop("decision", "the incoming branch changed; choose between the saved refs");
  if (m.head) git(ctx, root, ["update-ref", "--stdin"], { input: `update ${ref} ${m.head} ${current ?? "0".repeat(m.head.length)}\n` });
  if (m.branch) git(ctx, root, ["symbolic-ref", "HEAD", ref]);
}
function finish(ctx, project, j, side, repo, retry) {
  const root = repo.root, lock = join(j.gitDir, "index.lock"), m = j.incoming;
  const ours = inode(lock) === j.inode;
  if (!ours) throw new CarryStop("decision", `the carry lock was removed or replaced; your index is untouched. ${command(project)}`);
  const env = { GIT_INDEX_FILE: j.temp, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(side.dir, "objects")) };
  const run = (args, options = {}) => git(ctx, root, args, { ...options, env });
  if (head(ctx, root) === m.head && j.step === "head") {
    renameSync(lock, join(j.gitDir, "index"));
  } else {
    if (head(ctx, root) !== j.before.head || digest(existsSync(join(j.gitDir, "index")) ? readFileSync(join(j.gitDir, "index")) : Buffer.alloc(0)) !== j.indexHash) throw new CarryStop("decision", "the owner committed or staged during the interruption; both snapshots were kept");
    if (retry) {
      rmSync(`${j.temp}.lock`, { force: true });
      const current = snapshot(ctx, side, repo, root);
      const old = treeEntries(ctx, side, j.before.work), next = treeEntries(ctx, side, m.work), now = treeEntries(ctx, side, current.work);
      const edited = [...now].some(([path, row]) => !same(row, old.get(path)) && !same(row, next.get(path)));
      if (edited) { keep(ctx, side, current); throw new CarryStop("decision", "an owner edit was saved in a new before ref; incoming work is kept for a decision"); }
      const ignored = ignoredConflict(ctx, root, side, current.work, m.work);
      if (ignored) throw new CarryStop("decision", "an ignored file now blocks the remaining restore; both snapshots were kept");
      run(["read-tree", current.work]);
      run(["read-tree", "--reset", "-u", m.work]);
    } else {
      if (existsSync(join(j.gitDir, "index"))) copyFileSync(join(j.gitDir, "index"), j.temp);
      else run(["read-tree", "--empty"]);
      run(["read-tree", j.before.work]);
      run(["update-index", "-q", "--refresh"], { soft: true });
      run(["read-tree", "-m", "-u", j.before.work, m.work]);
    }
    if (existsSync(join(j.gitDir, "index"))) copyFileSync(join(j.gitDir, "index"), j.temp);
    else run(["read-tree", "--empty"]);
    run(["read-tree", "-m", "-i", j.before.index, m.index]);
    run(["update-index", "-q", "--refresh"], { soft: true });
    if (inode(lock) !== j.inode) throw new CarryStop("decision", "the lock changed while Git was moving files; the live index was left alone");
    writeFileSync(lock, readFileSync(j.temp), { flush: true });
    j.step = "head"; persist(ctx, project, j);
    moveHead(ctx, root, m, j.before.head);
    renameSync(lock, join(j.gitDir, "index"));
  }
  syncFolder(j.gitDir);
  const verify = snapshot(ctx, side, repo, root);
  const verified = verify.index === m.index && verify.work === m.work && verify.realHead === m.head;
  close(ctx, project, j);
  return { project, status: verified ? "restored" : "decision", outcome: verified ? "restored" : "branched", verified,
    message: verified ? "restored and verified" : "Git finished, but the files differ from the incoming snapshot; both snapshots were kept", decisions: [], parked: [], created: [] };
}
export function recover(ctx, project, place) {
  const j = readState(ctx.env, project).journal;
  if (!j) return null;
  try {
    const repo = openRepo(ctx, place || j.root);
    if (!repo || repo.root !== j.root) throw new CarryStop("decision", "the checkout moved or disappeared; snapshots remain in the carry store");
    const side = openStore(ctx, project, { repo });
    if (!j.before) { close(ctx, project, j); return { project, status: "decision", message: `interrupted before files moved; lock released. ${command(project)}` }; }
    return finish(ctx, project, j, side, repo, true);
  } catch (error) {
    close(ctx, project, j);
    return { project, status: "decision", message: `${error.message}. Before and incoming refs are kept. ${command(project)}` };
  }
}
export function applySnapshot(ctx, side, repo, snapshotRow, { fresh, read }) {
  const m = snapshotRow.manifest, project = m.project, gitDir = gitText(ctx, repo.root, ["rev-parse", "--absolute-git-dir"]);
  const busy = busyReason(gitDir);
  if (busy) throw new CarryStop("skip", `${busy}; use ${command(project)} after it finishes`);
  const prepared = join(gitDir, `carry-${randomUUID()}`), temp = `${prepared}.index`;
  writeFileSync(prepared, "", { flag: "wx", mode: 0o600, flush: true });
  const j = { root: repo.root, gitDir, prepared, temp, inode: inode(prepared), incoming: m, step: "prepared" };
  persist(ctx, project, j);
  try {
    linkSync(prepared, join(gitDir, "index.lock")); syncFolder(gitDir);
    const mine = snapshot(ctx, side, repo, repo.root);
    sideGit(ctx, side, ["update-ref", "refs/trantor/retained-incoming", m.workCommit]);
    j.before = keep(ctx, side, mine); j.indexHash = digest(mine.indexBytes ?? Buffer.alloc(0)); persist(ctx, project, j);
    sideGit(ctx, side, ["repack", "-a", "-d"]);
    const clear = read(true), id = stateId(clear);
    if (id === m.id) { close(ctx, project, j); return { outcome: "already", parked: [], created: [] }; }
    const clean = !mine.dirty && (!mine.realHead || (m.head && isAncestor(ctx, side.dir, mine.realHead, m.head)));
    if (!fresh && !m.lineage.includes(id) && !clean) throw new CarryStop("decision", "both machines changed; choose between the before and incoming refs");
    const ignored = ignoredConflict(ctx, repo.root, side, mine.work, m.work);
    if (ignored) throw new CarryStop("decision", "an ignored file would be replaced; both snapshots were kept");
    if (mine.skipped?.length || m.skipped?.length) {
      const before = treeEntries(ctx, side, mine.work), next = treeEntries(ctx, side, m.work);
      if ([...clear.skippedPaths].some(path => !same(before.get(path), next.get(path)))) throw new CarryStop("decision", "a held file differs; keep it here and choose between the saved snapshots");
    }
    git(ctx, repo.root, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", side.dir, m.workCommit, ...m.branches.map(row => row.sha)]);
    j.step = "apply"; persist(ctx, project, j);
    const result = finish(ctx, project, j, side, repo, false);
    result.backup = { command: `trantor carry backups ${project} --restore ${j.before.ref.split("/").at(-1)}` };
    for (const row of m.branches.filter(row => row.name !== m.branch)) {
      const branch = `refs/trantor/incoming/${m.machine}/branch/${digest(row.name).slice(0, 20)}`;
      const current = gitText(ctx, repo.root, ["rev-parse", "--verify", `refs/heads/${row.name}`], { soft: true });
      if (!current) result.created.push({ from: row.name, branch });
      else if (current !== row.sha && !isAncestor(ctx, side.dir, current, row.sha)) result.parked.push({ from: row.name, branch });
    }
    m.worktrees.forEach((row, i) => result.parked.push({ edits: true, from: row.name, branch: `refs/trantor/incoming/${m.machine}/worktree/${i + 1}` }));
    return result;
  } catch (error) { close(ctx, project, j); throw error; }
}
export function backups(ctx, project, id, remove) {
  const repo = openRepo(ctx, readState(ctx.env, project).root), side = openStore(ctx, project, { repo });
  const refs = sideText(ctx, side, ["for-each-ref", "--format=%(refname)", "refs/trantor/before/"]).split("\n").filter(Boolean);
  const ref = refs.find(ref => ref.split("/").at(-1) === (id || remove));
  if ((id || remove) && !ref) throw new CarryStop("decision", "that before ref was not found");
  if (remove) sideText(ctx, side, ["update-ref", "-d", ref]);
  let dir;
  if (id) { dir = `${repo.root}-carry-${id}`; sideText(ctx, side, ["worktree", "add", "--detach", dir, ref]); }
  return { project, status: "ok", dir, message: id ? `recovered in ${dir}` : remove ? "removed the selected before ref" : `${refs.length} before refs`,
    backups: refs.map(ref => ({ id: ref.split("/").at(-1), dir: side.dir, command: `trantor carry backups ${project} --restore ${ref.split("/").at(-1)}` })) };
}
