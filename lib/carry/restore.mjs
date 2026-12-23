// #17754: Git moves working files; carry owns only its journal, private indices and lock.
import { createHash, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, lstatSync, writeFileSync,
  readdirSync, readlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { CarryStop, bytes, git, gitList, gitText, isAncestor, syncFolder, shown, onDisk } from "./git.mjs";
import { readJournal, writeJournal, childAlive } from "./journal.mjs";
import { nameReason, originUrl } from "./policy.mjs";
import { treeEntries } from "./manifest.mjs";
import { readCheckout, stateId, busyReason } from "./snapshot.mjs";
import { openRepo, openStore, readState, writeState, sideText, sideGit, storeDirs, diskBytes, carryDir, protectFresh } from "./store.mjs";
const digest = data => createHash("sha256").update(data).digest("hex"), inode = path => { try {
  const s = lstatSync(path, { bigint: true });
  return `${s.dev}:${s.ino}`;
} catch { return null; } };
const overlap = (a, b) => a === b || a.startsWith(b + "/") || b.startsWith(a + "/"), same = (a, b) => a?.oid === b?.oid &&
  a?.mode === b?.mode;
const head = (ctx, root, required = false) => gitText(ctx, root, ["rev-parse", "--verify", "HEAD"], { soft: !required }),
  command = project => `trantor carry recover ${project}`;
function persist(ctx, project, journal) {
  if (journal) writeJournal(journal);
  const state = readState(ctx.env, project);
  writeState(ctx.env, project, {...state, root: journal?.root ?? state.root, journal});
}
const working = project => console.error(`carry is working; do not delete index.lock. After an interruption, run ${command(project)}`);
function requireLock(j, project) {
  if (inode(join(j.gitDir, "index.lock")) !== j.inode) throw Object.assign(new CarryStop("decision",
    `the lock was removed or replaced while the restore was running; carry stopped. ${command(project)}`), { lockRemoved: true });
}
function canFinish(ctx, j) {
  const m = j.incoming, branch = gitText(ctx, j.root, ["symbolic-ref", "--short", "-q", "HEAD"], {soft: true});
  return j.step === "head" && (j.before.head !== m.head || j.before.branch !== m.branch)
    && head(ctx, j.root, !!m.head) === m.head && branch === m.branch
    && digest(readFileSync(join(j.gitDir, "index.lock"))) === j.newIndexHash
    && digest(existsSync(join(j.gitDir, "index")) ? readFileSync(join(j.gitDir, "index")) : Buffer.alloc(0)) === j.indexHash;
}
function close(ctx, project, j) {
  const lock = join(j.gitDir, "index.lock");
  if (!j.copying && inode(lock) === j.inode) {
    if (canFinish(ctx, j)) {
      requireLock(j, project);
      renameSync(lock, join(j.gitDir, "index"));
    }
    else rmSync(lock);
  }
  if (!j.copying && existsSync(lock) && inode(lock) !== j.inode) {
    throw new CarryStop("skip", `Foreign lock ${lock}; check with git -C ${j.root} status. ${command(project)}`);
  }
  persist(ctx, project, null);
  if (j.copying) writeState(ctx.env, project, {...readState(ctx.env, project), pendingCopy: null});
  if (j.file) rmSync(j.file, {force: true});
  if (j.file) rmSync(j.file + ".copy", {force: true});
  delete ctx.journal;
  if (inode(j.prepared) === j.inode) rmSync(j.prepared);
  if (j.tempInode && inode(j.temp) === j.tempInode) rmSync(j.temp);
}
export function prepareFolder(ctx, root, format) {
  mkdirSync(dirname(root), { recursive: true });
  if (existsSync(root)) throw new CarryStop("error", "the destination already has files; keep them and choose another folder");
  git(ctx, dirname(root), ["init", "-q", "--template=", `--object-format=${format}`, root]);
}
export function restoreOrigin(ctx, root, origin) {
  const url = originUrl(origin);
  if (url && !gitText(ctx, root, ["config", "--get", "remote.origin.url"], {soft: true})) {
    git(ctx, root, ["remote", "add", "origin", url]);
    return `Origin set to ${url}`;
  }
  return "";
}
function snapshot(ctx, side, repo, root) { return readCheckout(ctx, side, repo, root, { parents: new Map(), tainted: new Set(), why:
  new Map() }, { ours: true, local: true }); }
export function keep(ctx, side, mine, label = "before") {
  const ic = sideText(ctx, side, ["commit-tree", mine.index, ...(mine.realHead ? ["-p", mine.realHead] : []), "-m", "carry before index"]);
  const canonical = sideText(ctx, side, ["commit-tree", mine.work, "-p", ic, "-m", "carry before canonical files"]);
  const wc = sideText(ctx, side, ["commit-tree", mine.raw ?? mine.work, "-p", ic, "-p", canonical, "-m", "carry before raw files"]),
    ref = `refs/trantor/before/${Date.now()}-${label}-${randomUUID()}`;
  sideText(ctx, side, ["update-ref", ref, wc, "0".repeat(wc.length)]);
  return { ref, commit: wc, index: mine.index, work: mine.work, head: mine.realHead, branch: mine.branch };
}
function ignoredConflict(ctx, root, side, before, after) {
  const old = treeEntries(ctx, side, before), next = treeEntries(ctx, side, after), changed = [...next].filter(([path, row]) => !same(row,
    old.get(path))).map(([path]) => path);
  return gitList(ctx, root, ["ls-files", "-oi", "--exclude-standard", "-z"]).find(path => changed.some(next => overlap(path, next)));
}
function moveHead(ctx, root, m, j, project) {
  const ref = m.branch ? `refs/heads/${m.branch}` : "HEAD", current = gitText(ctx, root, ["rev-parse", "--verify", ref], { soft: true });
  if (current && current !== j.branchTip && current !== m.head) throw new CarryStop("decision",
    "the incoming branch changed; choose between the saved refs");
  requireLock(j, project);
  if (m.head) git(ctx, root, ["update-ref", ...(!m.branch ? ["--no-deref"] : []), "--stdin"], { input:
    `update ${ref} ${m.head} ${current ?? "0".repeat(m.head.length)}\n` });
  if (m.branch) git(ctx, root, ["symbolic-ref", "HEAD", ref]);
}
function finish(ctx, project, j, side, repo, read) {
  const root = repo.root, lock = join(j.gitDir, "index.lock"), m = j.incoming;
  requireLock(j, project);
  const env = {GIT_INDEX_FILE: j.temp, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(side.dir, "objects"))};
  const run = (args, options = {}) => git(ctx, root, args, {...options, env});
  if (head(ctx, root, !!j.before.head) !== j.before.head || digest(existsSync(join(j.gitDir, "index")) ? readFileSync(join(j.gitDir,
    "index")) : Buffer.alloc(0)) !== j.indexHash) throw new CarryStop("decision",
    "the owner committed or staged during the interruption; both snapshots were kept");
  if (existsSync(join(j.gitDir, "index"))) copyFileSync(join(j.gitDir, "index"), j.temp);
  else run(["read-tree", "--empty"]);
  run(["read-tree", j.applyWork]);
  run(["update-index", "-q", "--refresh"], { soft: true });
  run(["read-tree", "-m", "-u", j.applyWork, m.work]);
  if (existsSync(join(j.gitDir, "index"))) copyFileSync(join(j.gitDir, "index"), j.temp);
  else run(["read-tree", "--empty"]);
  run(["read-tree", "-m", "-i", j.before.index, m.index]);
  run(["update-index", "-q", "--refresh"], { soft: true });
  requireLock(j, project);
  writeFileSync(lock, readFileSync(j.temp), { flush: true });
  j.newIndexHash = digest(readFileSync(lock));
  j.tempInode = inode(j.temp);
  j.step = "head";
  persist(ctx, project, j);
  moveHead(ctx, root, m, j, project);
  requireLock(j, project);
  renameSync(lock, join(j.gitDir, "index"));
  syncFolder(j.gitDir);
  const verify = read(true), verified = verify.index === m.index && verify.work === m.work && verify.realHead === m.head;
  if (!verified) keep(ctx, side, verify, "later");
  close(ctx, project, j);
  if (verified) writeState(ctx.env, project, { ...readState(ctx.env, project), root, work: m.work, deleted: m.deleted, stateId: m.id,
    lineage: [m.id, ...m.lineage] });
  return { project, status: verified ? "restored" : "decision", outcome: verified ? "restored" : "decision", verified,
    message: verified ? "restored and verified; trantor carry backups " + project :
      "Git finished, but the files differ from the incoming snapshot; both snapshots were kept", decisions: [], parked: [], created: [] };
}
function freshResult(project, j, dir, reason) {
  const id = j.before?.ref.split("/").at(-1), backup = id && {id, command: `trantor carry backups ${project} --restore ${id}`};
  return {project, status: "fresh", outcome: "fresh", dir, backup, parked: [], created: [],
    message: `${reason}. Complete incoming files in ${dir}; before backup ${id ?? "not needed"}. trantor carry backups ${project}`};
}
function freshMatches(ctx, side, j, dir) {
  const rows = treeEntries(ctx, side, j.incoming.work), seen = new Set();
  const walk = prefix => readdirSync(onDisk(dir, prefix), {encoding: "buffer"}).every(name => {
    const path = prefix + name.toString("latin1"), target = onDisk(dir, path), row = rows.get(path);
    if (path === ".git") return true;
    const info = lstatSync(target);
    if (info.isDirectory() && row?.mode !== "160000") return walk(path + "/");
    if (!row) return false;
    seen.add(path);
    if (row.mode === "160000") return info.isDirectory() && readdirSync(target).length === 0;
    const mode = info.isSymbolicLink() ? "120000" : info.isFile() ? (info.mode & 0o111 ? "100755" : "100644") : "";
    if (row.mode !== mode) return false;
    const data = mode === "120000" ? readlinkSync(target, {encoding: "buffer"}) : readFileSync(target);
    return createHash(side.format).update(`blob ${data.length}\0`).update(data).digest("hex") === row.oid;
  });
  try {
    return walk("") && seen.size === rows.size;
  } catch {
    return false;
  }
}
function freshCopy(ctx, project, j, side, reason = j.reason) {
  const cached = readState(ctx.env, project).fresh;
  if (!j.copying) {
    const left = busyReason(j.gitDir, {ours: true, refCheck: true});
    if (left) reason += `; ${left}`;
    const pendingCopy = {...j, copying: true, file: side.tmp("copy") + ".json", reason,
      fresh: join(carryDir(ctx.env), "fresh", `${project}-${randomUUID()}`)};
    writeState(ctx.env, project, {...readState(ctx.env, project), pendingCopy});
    close(ctx, project, j);
    j = pendingCopy;
  }
  if (cached?.commit === j.incoming.workCommit && cached.done && inode(cached.dir) === cached.inode) {
    if (freshMatches(ctx, side, j, cached.dir)) {
      writeState(ctx.env, project, {...readState(ctx.env, project), pendingCopy: null});
      close(ctx, project, j);
      return freshResult(project, j, cached.dir, reason);
    }
    reason += `; ${cached.dir} has your edits and was left alone`;
    j.reason = reason;
  }
  try {
    if (j.copying && existsSync(j.fresh)) {
      const kept = `${j.fresh}-kept-${randomUUID()}`;
      const owned = inode(j.fresh) === j.freshInode;
      reason += owned ? `; unfinished copy kept in ${kept}` : `; replaced copy ${j.fresh} left alone`;
      j.reason = reason;
      persist(ctx, project, j);
      if (existsSync(kept)) throw new CarryStop("decision", "the preserved copy path already exists; left alone");
      if (owned) renameSync(j.fresh, kept);
      else j.fresh = join(dirname(j.fresh), `${project}-${randomUUID()}`);
    }
    persist(ctx, project, j);
    mkdirSync(dirname(j.fresh), {recursive: true, mode: 0o700});
    const staging = join(dirname(j.fresh), `copy-folder-${randomUUID()}`);
    mkdirSync(staging, {mode: 0o700});
    j.freshInode = inode(staging);
    persist(ctx, project, j);
    ctx.journal = j.file;
    renameSync(staging, j.fresh);
    sideGit(ctx, side, ["repack", "-a", "-d"]);
    git(ctx, side.dir, ["init", "--quiet", "--template=", `--object-format=${side.format}`, j.fresh], {isolated: true});
    git(ctx, j.fresh, ["fetch", "--quiet", "--no-tags", "--update-shallow", "--no-write-fetch-head", "--", side.dir, j.incoming.workCommit],
      {isolated: true});
    git(ctx, j.fresh, ["checkout", "--quiet", "--detach", j.incoming.workCommit], {isolated: true});
    const origin = restoreOrigin(ctx, j.fresh, j.incoming.origin);
    if (origin) reason += `; ${origin}`;
    writeState(ctx.env, project, {...readState(ctx.env, project), pendingCopy: null, fresh: {
      dir: j.fresh, inode: j.freshInode, commit: j.incoming.workCommit, done: true}});
    close(ctx, project, j);
    return freshResult(project, j, j.fresh, reason);
  } catch (error) {
    return {project, status: "decision", outcome: "decision", parked: [], created: [],
      message: `Fresh copy failed: ${error.message}; incoming work remains in ${side.dir}. Try ${command(project)}`};
  }
}
function discover(ctx, project, place) {
  const state = readState(ctx.env, project), pointer = state.journal ?? state.pendingCopy;
  const stored = pointer?.file && (readJournal(pointer.file) ?? (pointer.project === project && pointer.incoming?.workCommit
    && pointer.gitDir && pointer.inode ? pointer : null));
  if (stored && (stored.copying || existsSync(stored.root))) return stored;
  let damaged = "";
  for (const path of new Set([place, process.cwd()].filter(Boolean))) {
    const repo = openRepo(ctx, path);
    if (!repo) continue;
    const gitDir = gitText(ctx, repo.root, ["rev-parse", "--absolute-git-dir"]);
    for (const file of readdirSync(gitDir).filter(name => /^carry-.*\.json$/.test(name))) {
      const j = readJournal(join(gitDir, file));
      if (!j && existsSync(join(gitDir, "index.lock"))) {
        const quoted = `'${repo.root.replaceAll("'", "'\\''")}'`;
        damaged = `${gitDir}/index.lock; check with lsof -a -c git +D ${quoted}. `
          + "The owner may delete that lock only if no Git process is running in this project";
      }
      if (j?.project !== project) continue;
      const moved = path => path && join(gitDir, path.split("/").at(-1));
      return {...j, root: repo.root, gitDir, file: join(gitDir, file), prepared: moved(j.prepared), temp: moved(j.temp)};
    }
  }
  if (damaged) throw new CarryStop("decision", `Damaged carry journals; check ${damaged}`);
  if (stored) throw new CarryStop("decision", `Checkout moved; run ${command(project)} from its new folder; journal kept`);
  return null;
}
export function recover(ctx, project, place) {
  const j = discover(ctx, project, place);
  if (!j) return null;
  const wait = ms => {
    const end = Math.min(ctx.deadline, Date.now() + ms);
    while (childAlive(j) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  };
  wait(5000);
  if (childAlive(j)) {
    try { process.kill(-j.child.pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH")
      throw error; }
    wait(1000);
  }
  if (childAlive(j)) throw new CarryStop("decision", `Git ${j.child.pid} could not be stopped; lock kept. ${command(project)}`);
  const repo = openRepo(ctx, j.root) ?? (j.copying && place ? openRepo(ctx, place) : null);
  if (!repo && !j.copying) throw new CarryStop("decision", `Checkout moved; run ${command(project)} from its new folder; journal kept`);
  const side = openStore(ctx, project, {repo, format: j.incoming.work.length === 64 ? "sha256" : "sha1"});
  if (!sideGit(ctx, side, ["cat-file", "-e", j.incoming.workCommit], {soft: true})) {
    close(ctx, project, j);
    return {project, status: "decision", message: `Incoming copy unavailable; existing folders kept, saving is ready. `
      + `Retrieve it with trantor carry restore ${project} --from ${j.incoming.machine} --quiet`};
  }
  writeJournal(j);
  ctx.journal = j.file;
  if (j.copying) return freshCopy(ctx, project, j, side);
  const lock = join(j.gitDir, "index.lock");
  if (!j.copying && existsSync(lock) && inode(lock) !== j.inode) {
    throw new CarryStop("skip", `Foreign lock ${lock}; check with git -C ${j.root} status. ${command(project)}`);
  }
  working(project);
  if (!j.moving) {
    close(ctx, project, j);
    return {project, status: "decision", message: `Interrupted before any checkout change. ${command(project)}`};
  }
  if (inode(lock) === j.inode && canFinish(ctx, j)) {
    requireLock(j, project);
    renameSync(lock, join(j.gitDir, "index"));
  }
  const after = snapshot(ctx, side, repo, j.root);
  keep(ctx, side, after, "interrupted");
  return freshCopy(ctx, project, j, side, "This checkout may be part old and part new; recovery left its files unchanged");
}
function branchDetails(ctx, side, repo, m, result) {
  for (const row of m.branches.filter(row => row.name !== m.branch)) {
    const branch = `refs/trantor/incoming/${m.machine}/branch/${digest(row.name).slice(0, 20)}`, current = gitText(ctx, repo.root, [
      "rev-parse", "--verify", `refs/heads/${row.name}`], { soft: true });
    if (!current) result.created.push({ from: row.name, branch });
    else if (current !== row.sha && !isAncestor(ctx, side.dir, current, row.sha)) result.parked.push({ from: row.name, branch });
  }
  m.worktrees.forEach((row, i) => result.parked.push({ edits: true, from: row.name, branch:
    `refs/trantor/incoming/${m.machine}/worktree/${i + 1}` }));
  return result;
}
function plainReason(ctx, side, repo, row, mine, clear, fresh) {
  const m = row.manifest, root = repo.root;
  const old = treeEntries(ctx, side, clear.work), beforeIndex = treeEntries(ctx, side, mine.index);
  const sameEntry = (a, b) => a?.oid === b?.oid && a?.mode === b?.mode;
  const changed = [...new Set([...old.keys(), ...row.work.keys()])]
    .filter(path => !sameEntry(old.get(path), row.work.get(path)));
  const clean = !clear.dirty && (!mine.realHead || (m.head && isAncestor(ctx, side.dir, mine.realHead, m.head)));
  if (!fresh && !m.lineage.includes(stateId(clear)) && !clean) return "Both machines changed";
  if (m.held.length || clear.held) return "A held commit requires a separate checkout";
  if (m.branch) {
    const ref = `refs/heads/${m.branch}`;
    const tip = gitText(ctx, root, ["rev-parse", "--verify", ref], {soft: true});
    if ((openRepo(ctx, root)?.occupied ?? repo.occupied).includes(ref)) {
      return "The incoming branch is open in another worktree";
    }
    if (tip && tip !== mine.realHead && (!m.head || !isAncestor(ctx, side.dir, tip, m.head))) {
      return "The incoming branch diverged here";
    }
    const branches = gitText(ctx, root, ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"]).split("\n");
    if (branches.some(name => name !== m.branch && overlap(name,
      m.branch))) return "The incoming branch name conflicts with a local branch";
  }
  if (gitText(ctx, root, ["config", "--bool", "core.sparseCheckout"], {soft: true}) === "true") return "Sparse checkout";
  if (mine.submodules.length || m.submodules.length) return "Submodules require a separate checkout";
  if ([...mine.skipped, ...m.skipped].some(row => row.reason.includes("separate git"))) return "Nested repository";
  const ignored = ignoredConflict(ctx, root, side, clear.work, m.work);
  if (ignored) return "An ignored file is in the way";
  const untracked = [...row.work.keys()].filter(path => !row.index.has(path));
  if (untracked.length && git(ctx, root, ["check-ignore", "--no-index", "-z", "--stdin"],
    {soft: true, input: bytes(untracked.join("\0") + "\0")} )?.length) return "Incoming untracked files are ignored here";
  const local = gitList(ctx, root, ["ls-files", "-o", "--exclude-standard", "-z"]);
  if (local.some(path => nameReason(path) && changed.some(next => overlap(path, next)))) return "A local secret file is in the way";
  if (local.some(path => !nameReason(path) && !row.work.has(path) && !m.deleted.includes(
    path))) return "An omitted local file is not a deletion";
  for (const path of clear.skippedPaths) {
    if (beforeIndex.has(path) && (!sameEntry(beforeIndex.get(path), row.index.get(path))
    || !sameEntry(treeEntries(ctx, side, mine.raw ?? mine.work).get(path), row.work.get(path)))) return "A held file differs";
  }
  const folded = [...row.work.keys()].map(path => bytes(path).toString("utf8").normalize("NFC").toLowerCase());
  if (gitText(ctx, root, ["config", "--bool", "core.ignorecase"], {soft: true}) === "true"
  && new Set(folded).size !== folded.length) return "Incoming names conflict on this disk";
  return filterReason(ctx, side, root, row, changed);
}

function filterReason(ctx, side, root, row, changed) {
  const m = row.manifest;
  if (!changed.length) return "";
  const index = side.tmp("attributes"), folder = side.tmp("filters"), checked = new Set();
  mkdirSync(folder);
  const env = {GIT_INDEX_FILE: index, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(side.dir, "objects"))};
  try {
    git(ctx, root, ["read-tree", m.work], {env});
    const attrs = gitList(ctx, root, ["check-attr", "--cached", "-z", "--stdin", "filter"],
      {env, input: bytes(changed.join("\0") + "\0")});
    for (let i = 2; i < attrs.length; i += 3) {
      const filter = attrs[i];
      if (["unset", "unspecified"].includes(filter) || checked.has(filter)) continue;
      const path = attrs[i - 2], entry = row.work.get(path);
      if (!entry) continue;
      if (!checked.size) {
        const names = [...row.work.keys()].filter(path => path.split("/").at(-1) === ".gitattributes");
        if (names.length) git(ctx, root, ["checkout-index", `--prefix=${folder}/`, "-z", "--stdin"],
          {env, input: bytes(names.join("\0") + "\0")});
      }
      checked.add(filter);
      if (!gitText(ctx, root, ["config", "--get", `filter.${filter}.process`], {soft: true})
      && !gitText(ctx, root, ["config", "--get", `filter.${filter}.smudge`], {soft:
        true})) return "A moving file's filter is not installed";
      try {
        const probe = {env: {...env, GIT_WORK_TREE: folder}}, required = ["-c", `filter.${filter}.required=true`];
        git(ctx, root, [...required, "checkout-index", "--force", `--prefix=${folder}/`, "--", shown(path)], probe);
        git(ctx, root, [...required, "add", "--", shown(path)], probe);
        const clean = gitText(ctx, root, ["rev-parse", `:0:${shown(path)}`], probe);
        if (clean !== entry.oid) return "A moving file's filter does not round trip";
      } catch { return "A moving file's filter could not run"; }
    }
  } finally {
    rmSync(index, {force: true});
    rmSync(folder, {recursive: true});
  }
  return "";
}

export function applySnapshot(ctx, side, repo, snapshotRow, { fresh, read }) {
  const m = snapshotRow.manifest, project = m.project, gitDir = gitText(ctx, repo.root, ["rev-parse", "--absolute-git-dir"]),
    busy = busyReason(gitDir);
  if (busy) throw new CarryStop("skip", `${busy}; use ${command(project)} after it finishes`);
  const prepared = join(gitDir, `carry-${randomUUID()}`), temp = `${prepared}.index`;
  writeFileSync(prepared, "", { flag: "wx", mode: 0o600, flush: true });
  const j = { project, file: `${prepared}.json`, root: repo.root, gitDir, prepared, temp,
    inode: inode(prepared), incoming: m, step: "prepared" };
  persist(ctx, project, j);
  ctx.journal = j.file;
  try {
    linkSync(prepared, join(gitDir, "index.lock"));
    working(project);
    syncFolder(gitDir);
    const mine = snapshot(ctx, side, repo, repo.root);
    sideGit(ctx, side, ["update-ref", `refs/trantor/retained-incoming/${m.workCommit}`, m.workCommit]);
    j.before = keep(ctx, side, mine);
    j.indexHash = digest(mine.indexBytes ?? Buffer.alloc(0));
    persist(ctx, project, j);
    sideGit(ctx, side, ["repack", "-a", "-d"]);
    rmSync(join(side.dir, "objects", "info", "alternates"), { force: true });
    const clear = read(true), id = stateId(clear);
    if (id === m.id) {
      close(ctx, project, j);
      return branchDetails(ctx, side, repo, m, { outcome: "already", parked: [], created: [] });
    }
    const reason = plainReason(ctx, side, repo, snapshotRow, mine, clear, fresh);
    if (reason) return freshCopy(ctx, project, j, side, reason);
    j.applyWork = clear.work;
    j.branchTip = gitText(ctx, repo.root, ["rev-parse", "--verify", m.branch ? `refs/heads/${m.branch}` : "HEAD"], {soft: true});
    git(ctx, repo.root, ["fetch", "--quiet", "--no-tags", "--update-shallow", "--no-write-fetch-head", "--", side.dir, m.workCommit,
      j.before.commit, ...m.branches.map(row => row.sha)]);
    j.step = "apply";
    j.moving = true;
    persist(ctx, project, j);
    const result = finish(ctx, project, j, side, repo, read);
    result.backup = { id: j.before.ref.split("/").at(-1), command: `trantor carry backups ${project} --restore ${j.before.ref.split("/").at(
      -1)}` };
    return branchDetails(ctx, side, repo, m, result);
  } catch (error) {
    if (error.lockRemoved) throw error;
    if (j.moving) {
      keep(ctx, side, snapshot(ctx, side, repo, repo.root), "interrupted");
      return freshCopy(ctx, project, j, side, "Git stopped during the first apply; this checkout was left as it is");
    }
    close(ctx, project, j);
    throw error;
  }
}
export function backups(ctx, project, id, remove) {
  const repo = openRepo(ctx, readState(ctx.env, project).root), current = openStore(ctx, project, { repo }), rows = [];
  for (const dir of storeDirs(ctx.env, project)) {
    const side = {dir}, size = diskBytes(dir);
    if (dir !== current.dir) rows.push({id: dir.split("/").at(-1), dir, bytes: size, kind: "retired-store"});
    for (const line of sideText(ctx, side, ["for-each-ref", "--format=%(refname) %(creatordate:iso-strict)", "refs/trantor/before/"]).split(
      "\n").filter(Boolean)) {
      const [ref, time] = line.split(" ");
      rows.push({id: ref.split("/").at(-1), ref, dir, time, command: `trantor carry backups ${project} --restore ${ref.split("/").at(
        -1)}`});
    }
  }
  const row = rows.find(row => row.id === (id || remove));
  if ((id || remove) && !row) throw new CarryStop("decision", "that before ref was not found");
  if (remove) {
    if (row.ref) sideText(ctx, row, ["update-ref", "-d", row.ref]);
    else {
      protectFresh(row.dir);
      rmSync(row.dir, {recursive: true});
    }
  }
  let dir;
  if (id && row.ref) {
    dir = `${repo?.root ?? readState(ctx.env, project).root}-carry-${id}`;
    const attributes = join(row.dir, "info", "attributes"), literal = "* -filter -text -ident -working-tree-encoding\n";
    if (existsSync(attributes) && readFileSync(attributes, "utf8") !== literal) throw new CarryStop("decision",
      "the backup store has foreign attributes; left alone");
    mkdirSync(dir, {mode: 0o700});
    writeFileSync(attributes, literal, { mode: 0o600, flush: true });
    sideText(ctx, row, ["worktree", "add", "--detach", dir, row.ref]);
  }
  return { project, status: "ok", dir: dir ?? row?.dir, message: dir ? `recovered in ${dir}` : remove ? "removed the selected backup" :
    `${rows.length} backups`, backups: rows };
}
export function pruneBefore(ctx, side) {
  const rows = sideText(ctx, side, ["for-each-ref", "--format=%(refname) %(objectname) %(subject)", "refs/trantor/before/"])
    .split("\n").filter(row => /^refs\/trantor\/before\/\d{13}-save-[0-9a-f-]{36} /.test(row)
      && row.endsWith(" carry before raw files"))
    .map(row => row.split(" ")).sort((a, b) => Number(b[0].split("/").at(-1).split("-")[0])
  - Number(a[0].split("/").at(-1).split("-")[0]));
  const cutoff = Date.now() - 14 * 86400000;
  const old = rows.slice(20).filter(([ref]) => Number(ref.split("/").at(-1).split("-")[0]) < cutoff);
  if (old.length) sideGit(ctx, side, ["update-ref", "--stdin"], {input: old.map(([ref, oid]) => `delete ${ref} ${oid}\n`).join("")});
  return old.length;
}
