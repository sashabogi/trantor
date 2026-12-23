// #17754: Git moves working files; carry owns only its journal, private indices and lock.
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CarryStop, bytes, git, gitList, gitText, isAncestor, syncFolder } from "./git.mjs";
import { treeEntries } from "./manifest.mjs";
import { readCheckout, stateId, busyReason } from "./snapshot.mjs";
import { openRepo, openStore, readState, writeState, sideText, sideGit, storeDirs, diskBytes } from "./store.mjs";
const digest = data => createHash("sha256").update(data).digest("hex"), inode = path => { try { const s = statSync(path, { bigint: true }); return `${s.dev}:${s.ino}`; } catch { return null; } };
const overlap = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/"), same = (a, b) => a?.oid === b?.oid && a?.mode === b?.mode;
const head = (ctx, root) => gitText(ctx, root, ["rev-parse", "--verify", "HEAD"], { soft: true }), command = project => `trantor carry recover ${project}`;
const persist = (ctx, project, journal) => writeState(ctx.env, project, { ...readState(ctx.env, project), journal });
const working = project => console.error(`carry is working; do not delete index.lock. After an interruption, run ${command(project)}`);
function requireLock(j, project) {
  if (inode(join(j.gitDir, "index.lock")) !== j.inode) throw Object.assign(new CarryStop("decision", `the lock was removed or replaced while the restore was running; carry stopped. ${command(project)}`), { lockRemoved: true });
}
function close(ctx, project, j) {
  const lock = join(j.gitDir, "index.lock"); if (inode(lock) === j.inode) {
    if (j.step === "head" && head(ctx, j.root) === j.incoming.head) { requireLock(j, project); renameSync(lock, join(j.gitDir, "index")); }
    else rmSync(lock);
  }
  persist(ctx, project, null);
  for (const path of [j.prepared, j.temp, `${j.temp}.lock`]) if (path) rmSync(path, { force: true });
}
export function prepareFolder(ctx, root, format) {
  mkdirSync(dirname(root), { recursive: true }); if (existsSync(root)) throw new CarryStop("error", "the destination already has files; keep them and choose another folder");
  git(ctx, dirname(root), ["init", "-q", "--template=", `--object-format=${format}`, root]);
}
function snapshot(ctx, side, repo, root) { return readCheckout(ctx, side, repo, root, { parents: new Map(), tainted: new Set(), why: new Map() }, { ours: true, local: true }); }
export function keep(ctx, side, mine) {
  const ic = sideText(ctx, side, ["commit-tree", mine.index, ...(mine.realHead ? ["-p", mine.realHead] : []), "-m", "carry before index"]);
  const canonical = sideText(ctx, side, ["commit-tree", mine.work, "-p", ic, "-m", "carry before canonical files"]);
  const wc = sideText(ctx, side, ["commit-tree", mine.raw ?? mine.work, "-p", ic, "-p", canonical, "-m", "carry before raw files"]), ref = `refs/trantor/before/${Date.now()}-${randomUUID()}`;
  sideText(ctx, side, ["update-ref", ref, wc, "0".repeat(wc.length)]); return { ref, commit: wc, index: mine.index, work: mine.work, head: mine.realHead, branch: mine.branch };
}
function ignoredConflict(ctx, root, side, before, after) {
  const old = treeEntries(ctx, side, before), next = treeEntries(ctx, side, after), changed = [...next].filter(([path, row]) => !same(row, old.get(path))).map(([path]) => path);
  return gitList(ctx, root, ["ls-files", "-oi", "--exclude-standard", "-z"]).find(path => changed.some(next => overlap(path, next)));
}
function moveHead(ctx, root, m, old, j, project) {
  const ref = m.branch ? `refs/heads/${m.branch}` : "HEAD", current = gitText(ctx, root, ["rev-parse", "--verify", ref], { soft: true });
  if (current && current !== old && current !== m.head) throw new CarryStop("decision", "the incoming branch changed; choose between the saved refs");
  requireLock(j, project);
  if (m.head) git(ctx, root, ["update-ref", ...(!m.branch ? ["--no-deref"] : []), "--stdin"], { input: `update ${ref} ${m.head} ${current ?? "0".repeat(m.head.length)}\n` });
  if (m.branch) git(ctx, root, ["symbolic-ref", "HEAD", ref]);
}
function finish(ctx, project, j, side, repo, retry) {
  const root = repo.root, lock = join(j.gitDir, "index.lock"), m = j.incoming, ours = inode(lock) === j.inode, installed = j.step === "head" && inode(join(j.gitDir, "index")) === j.inode && head(ctx, root) === m.head;
  if (!ours && !installed) throw new CarryStop("decision", `the carry lock was removed or replaced; your index is untouched. ${command(project)}`);
  const env = { GIT_INDEX_FILE: j.temp, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(side.dir, "objects")) }, run = (args, options = {}) => git(ctx, root, args, { ...options, env: { ...env, GIT_INDEX_FILE: j.temp } });
  if (j.step === "head") {
    if (![j.before.head, m.head].includes(head(ctx, root))) throw new CarryStop("decision", "HEAD changed after the interruption; both snapshots are kept");
    if (!installed) { moveHead(ctx, root, m, j.before.head, j, project); requireLock(j, project); renameSync(lock, join(j.gitDir, "index")); }
  } else {
    if (head(ctx, root) !== j.before.head || digest(existsSync(join(j.gitDir, "index")) ? readFileSync(join(j.gitDir, "index")) : Buffer.alloc(0)) !== j.indexHash) throw new CarryStop("decision", "the owner committed or staged during the interruption; both snapshots were kept");
    if (retry) {
      j.temp = `${j.prepared}.retry-${randomUUID()}`; persist(ctx, project, j);
      const current = snapshot(ctx, side, repo, root), old = treeEntries(ctx, side, j.before.work), next = treeEntries(ctx, side, m.work), now = treeEntries(ctx, side, current.work);
      const edited = [...now].some(([path, row]) => !same(row, old.get(path)) && !same(row, next.get(path)));
      if (edited) { keep(ctx, side, current); throw new CarryStop("decision", "an owner edit was saved in a new before ref; incoming work is kept for a decision"); }
      const ignored = ignoredConflict(ctx, root, side, current.work, m.work); if (ignored) throw new CarryStop("decision", "an ignored file now blocks the remaining restore; both snapshots were kept");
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
    requireLock(j, project);
    writeFileSync(lock, readFileSync(j.temp), { flush: true });
    j.step = "head"; persist(ctx, project, j);
    moveHead(ctx, root, m, j.before.head, j, project);
    requireLock(j, project);
    renameSync(lock, join(j.gitDir, "index"));
  }
  syncFolder(j.gitDir);
  const verify = snapshot(ctx, side, repo, root), verified = verify.index === m.index && verify.work === m.work && verify.realHead === m.head;
  if (!verified) keep(ctx, side, verify);
  close(ctx, project, j);
  if (verified) writeState(ctx.env, project, { ...readState(ctx.env, project), root, work: m.work, deleted: m.deleted, stateId: m.id, lineage: [m.id, ...m.lineage] });
  return { project, status: verified ? "restored" : "decision", outcome: verified ? "restored" : "branched", verified,
    message: verified ? "restored and verified; trantor carry backups " + project : "Git finished, but the files differ from the incoming snapshot; both snapshots were kept", decisions: [], parked: [], created: [] };
}
export function recover(ctx, project, place) {
  const j = readState(ctx.env, project).journal; if (!j) return null;
  try {
    if (inode(join(j.gitDir, "index.lock")) === j.inode) working(project);
    const repo = openRepo(ctx, place || j.root); if (!repo) throw new CarryStop("decision", "the checkout disappeared; snapshots remain in the carry store");
    if (repo.root !== j.root) {
      const moved = gitText(ctx, repo.root, ["rev-parse", "--absolute-git-dir"]);
      if (inode(join(moved, "index.lock")) !== j.inode) throw new CarryStop("decision", "the moved checkout does not hold our lock; saved snapshots remain");
      j.prepared = join(moved, j.prepared.split("/").at(-1)); j.temp = join(moved, j.temp.split("/").at(-1)); j.gitDir = moved; j.root = repo.root; persist(ctx, project, j);
    }
    const side = openStore(ctx, project, { repo }); if (!j.before) { close(ctx, project, j); return { project, status: "decision", message: `interrupted before files moved; lock released. ${command(project)}` }; }
    const result = finish(ctx, project, j, side, repo, true); return { ...result, message: `${result.message}. ${command(project)}` };
  } catch (error) {
    if (error.lockRemoved) throw error;
    close(ctx, project, j); return { project, status: "decision", message: `${error.message}. Before and incoming refs are kept. ${command(project)}` };
  }
}
function branchDetails(ctx, side, repo, m, result) {
    for (const row of m.branches.filter(row => row.name !== m.branch)) {
      const branch = `refs/trantor/incoming/${m.machine}/branch/${digest(row.name).slice(0, 20)}`, current = gitText(ctx, repo.root, ["rev-parse", "--verify", `refs/heads/${row.name}`], { soft: true });
      if (!current) result.created.push({ from: row.name, branch });
      else if (current !== row.sha && !isAncestor(ctx, side.dir, current, row.sha)) result.parked.push({ from: row.name, branch });
    }
    m.worktrees.forEach((row, i) => result.parked.push({ edits: true, from: row.name, branch: `refs/trantor/incoming/${m.machine}/worktree/${i + 1}` }));
  return result;
}
export function applySnapshot(ctx, side, repo, snapshotRow, { fresh, read }) {
  const m = snapshotRow.manifest, project = m.project, gitDir = gitText(ctx, repo.root, ["rev-parse", "--absolute-git-dir"]), busy = busyReason(gitDir);
  if (busy) throw new CarryStop("skip", `${busy}; use ${command(project)} after it finishes`);
  const prepared = join(gitDir, `carry-${randomUUID()}`), temp = `${prepared}.index`; writeFileSync(prepared, "", { flag: "wx", mode: 0o600, flush: true });
  const j = { root: repo.root, gitDir, prepared, temp, inode: inode(prepared), incoming: m, step: "prepared" }; persist(ctx, project, j);
  try {
    linkSync(prepared, join(gitDir, "index.lock"));
    working(project);
    syncFolder(gitDir);
    const mine = snapshot(ctx, side, repo, repo.root);
    sideGit(ctx, side, ["update-ref", `refs/trantor/retained-incoming/${m.workCommit}`, m.workCommit]);
    j.before = keep(ctx, side, mine); j.indexHash = digest(mine.indexBytes ?? Buffer.alloc(0)); persist(ctx, project, j);
    sideGit(ctx, side, ["repack", "-a", "-d"]);
    rmSync(join(side.dir, "objects", "info", "alternates"), { force: true });
    const clear = read(true), id = stateId(clear);
    if (id === m.id) { close(ctx, project, j); return branchDetails(ctx, side, repo, m, { outcome: "already", parked: [], created: [] }); }
    const clean = !mine.dirty && (!mine.realHead || (m.head && isAncestor(ctx, side.dir, mine.realHead, m.head)));
    if (!fresh && !m.lineage.includes(id) && !clean) throw new CarryStop("decision", "both machines changed or staged work; choose between the before and incoming refs");
    const incomingPaths = [...snapshotRow.work.keys()].map(path => bytes(path).toString("utf8").normalize("NFC").toLowerCase());
    if (gitText(ctx, repo.root, ["config", "--get", "core.ignorecase"], { soft: true }) === "true" && new Set(incomingPaths).size !== incomingPaths.length) throw new CarryStop("decision", "incoming paths have the same name on this disk");
    const prior = treeEntries(ctx, side, mine.work), staged = treeEntries(ctx, side, mine.index);
    if ([...prior].some(([path, row]) => row.mode === "160000" && snapshotRow.work.get(path)?.mode !== "160000")) throw new CarryStop("decision", "a submodule would be removed; keep its local work and choose between the saved snapshots");
    if ([...prior.keys()].some(path => !staged.has(path) && !snapshotRow.work.has(path) && ![...snapshotRow.work.keys()].some(next => overlap(path, next)) && !m.deleted.includes(path))) throw new CarryStop("decision", "an omitted local file is not a deletion; choose between the saved snapshots");
    const untracked = [...snapshotRow.work.keys()].filter(path => !snapshotRow.index.has(path));
    if (untracked.length && git(ctx, repo.root, ["check-ignore", "--no-index", "-z", "--stdin"], { soft: true, input: bytes(untracked.join("\0") + "\0") })?.length) throw new CarryStop("decision", "incoming files match this checkout's ignore rules");
    if (m.branch && gitText(ctx, repo.root, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]).split("\n").some(name => name !== m.branch && overlap(name, m.branch))) throw new CarryStop("decision", `branch ${m.branch} clashes with a local branch name`);
    const ignored = ignoredConflict(ctx, repo.root, side, mine.work, m.work); if (ignored) throw new CarryStop("decision", "an ignored file would be replaced; both snapshots were kept");
    if (mine.skipped?.length || m.skipped?.length) {
      const before = treeEntries(ctx, side, mine.work), next = treeEntries(ctx, side, m.work);
      if ([...clear.skippedPaths].some(path => !same(before.get(path), next.get(path)))) throw new CarryStop("decision", "a held file differs; keep it here and choose between the saved snapshots");
    }
    git(ctx, repo.root, ["fetch", "--quiet", "--no-tags", "--update-shallow", "--no-write-fetch-head", "--", side.dir, m.workCommit, ...m.branches.map(row => row.sha)]);
    j.step = "apply"; persist(ctx, project, j);
    const result = finish(ctx, project, j, side, repo, false); result.backup = { id: j.before.ref.split("/").at(-1), command: `trantor carry backups ${project} --restore ${j.before.ref.split("/").at(-1)}` };
    return branchDetails(ctx, side, repo, m, result);
  } catch (error) {
    if (error.lockRemoved) throw error;
    if (j.step === "apply") { j.before = keep(ctx, side, snapshot(ctx, side, repo, repo.root)); error.kind = "decision"; }
    close(ctx, project, j);
    if (error.kind === "decision") return { outcome: "branched", message: `${error.message}; use trantor carry backups ${project}`, backup: j.before && { id: j.before.ref.split("/").at(-1), command: `trantor carry backups ${project} --restore ${j.before.ref.split("/").at(-1)}` }, reason: error.message, branch: `refs/trantor/incoming/${m.machine}/work`, parked: [], created: [] };
    throw error;
  }
}
export function backups(ctx, project, id, remove) {
  const repo = openRepo(ctx, readState(ctx.env, project).root), current = openStore(ctx, project, { repo }), rows = [];
  for (const dir of storeDirs(ctx.env, project)) {
    const side = {dir}, size = diskBytes(dir); if (dir !== current.dir) rows.push({id: dir.split("/").at(-1), dir, bytes: size, kind: "retired-store"});
    for (const line of sideText(ctx, side, ["for-each-ref", "--format=%(refname) %(creatordate:iso-strict)", "refs/trantor/before/"]).split("\n").filter(Boolean)) {
      const [ref, time] = line.split(" "); rows.push({id: ref.split("/").at(-1), ref, dir, time, command: `trantor carry backups ${project} --restore ${ref.split("/").at(-1)}`});
    }
  }
  const row = rows.find(row => row.id === (id || remove)); if ((id || remove) && !row) throw new CarryStop("decision", "that before ref was not found");
  if (remove) { if (row.ref) sideText(ctx, row, ["update-ref", "-d", row.ref]); else rmSync(row.dir, {recursive: true}); }
  let dir; if (id && row.ref) {
    dir = `${repo?.root ?? readState(ctx.env, project).root}-carry-${id}`; const attributes = join(row.dir, "info", "attributes"), literal = "* -filter -text -ident -working-tree-encoding\n";
    if (existsSync(attributes) && readFileSync(attributes, "utf8") !== literal) throw new CarryStop("decision", "the backup store has foreign attributes; left alone");
    writeFileSync(attributes, literal, { mode: 0o600, flush: true }); sideText(ctx, row, ["worktree", "add", "--detach", dir, row.ref]);
  }
  return { project, status: "ok", dir: dir ?? row?.dir, message: dir ? `recovered in ${dir}` : remove ? "removed the selected backup" : `${rows.length} backups`, backups: rows };
}
