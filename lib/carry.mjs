// #17754: carry a live project's unfinished work to another machine and back, without touching what the user sees.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { asNumber, asRecord, asString } from "./decode.mjs";
import { machineLabel } from "./machine-label.mjs";
import { busDirFor, checkoutFor, devRootFor, handoffDir, hostId, isProjectId, localCheckoutFor, readConfig, readOrchSessionRecord, readProjectConfig } from "./project.mjs";
import { redact } from "./scrub.mjs";
import { archive, backups, describeBackup } from "./carry/backups.mjs";
import { recoverTransaction } from "./carry/transaction.mjs";
import { recoverIndex } from "./carry/index.mjs";
import { CarryStop, git, gitText, remaining } from "./carry/git.mjs";
import { SCHEMA_VERSION, fetchSnapshot, listSnapshots, parseManifest, verifySnapshot } from "./carry/manifest.mjs";
import { contentReason, refPart, safeBranch, safeText } from "./carry/policy.mjs";
import { createRemote, listRemote, machineRef, parseRemote, requireNotProjectRemote, requirePrivateHost } from "./carry/remote.mjs";
import { applySnapshot, prepareFolder } from "./carry/restore.mjs";
import { clearCommit, deletions, omissions, readCheckout, scanCommits, stateId } from "./carry/snapshot.mjs";
import { carryDir, installationId, lockProject, openRepo, openStore, readState, replaceRefs, retireStore, savedProjects, shallowOf, sideGit, sideText, writeState } from "./carry/store.mjs";

const MB = 1024 * 1024, SECOND = 1000, DAY = 86400 * SECOND;
const LINEAGE = 500;

export const carryMachine = (env = process.env) => refPart(safeText(machineLabel(readConfig(env)) || hostId())).slice(0, 39) + "." + installationId(env);
const labelOf = machine => machine.replace(/\.[a-f0-9]{20}$/, "");

function context(env, timeoutMs) {
  const maxMb = asNumber(readConfig(env).carryMaxFileMb);
  return { env, deadline: Date.now() + timeoutMs, maxFile: (maxMb > 0 ? maxMb : 20) * MB, maxTotal: 500 * MB };
}

function remoteFor(env, project) {
  const own = asString(readProjectConfig(project, env).carryRemote), shared = asString(readConfig(env).carryRemote);
  if (!own && !shared) throw new CarryStop("error", "no carry remote is set; run: trantor config set carryRemote host:/path/<project>.git");
  if (!own && !shared.includes("<project>")) throw new CarryStop("error", "carryRemote must contain <project>, so projects do not share one repository");
  return parseRemote(own || shared, project);
}

const failure = (project, error) => {
  if (error instanceof CarryStop) return { project, status: error.kind === "skip" ? "skipped" : error.kind === "decision" ? "decision" : "error", message: error.message };
  return { project, status: "error", message: redact(error.message) };
};

/** Runs one project's work under its lock and turns every stop into a plain result. */
async function guarded(env, project, work, dir = "") {
  if (!isProjectId(project)) return { project, status: "error", message: "that is not a project name" };
  let release = null;
  try {
    release = lockProject(env, project);
    if (!release) return { project, status: "skipped", message: "another carry run is working on this project" };
    const place = dir || localCheckoutFor(project, process.cwd(), env) || readState(env, project).root;
    recoverIndex(env, project, place);
    const recovered = recoverTransaction(context(env, 900 * SECOND), project, place);
    if (recovered) return recovered;
    try { return await work(); }
    catch (error) {
      // The user's own git gc can drop commits this store still points at. A new store fixes that.
      if (!/bad object|invalid (?:object|sha1 pointer)|object [0-9a-f]+ not found|unable to (?:read|normalize)|did not send all|missing (?:blob|tree|commit|object)|is missing here/.test(error.message)) throw error;
      retireStore(env, project);
      return await work();
    }
  } catch (error) { return failure(project, error); }
  finally { release?.(); }
}

function newestHandoff(env, project) {
  try {
    const dir = env === process.env ? handoffDir() : join(busDirFor(env), "handoffs");
    return readdirSync(dir).filter(name => name.startsWith(`${project}-`) && /^\d+\.json$/.test(name.slice(project.length + 1)))
      .sort((a, b) => Number(a.slice(project.length + 1, -5)) - Number(b.slice(project.length + 1, -5))).at(-1)?.slice(0, -5) ?? "";
  } catch { return ""; }
}

/** The project's address without any login in it, for the person setting up the other machine. */
function originAddress(ctx, repo) {
  const url = gitText(ctx, repo.root, ["config", "--get", "remote.origin.url"], { soft: true }) || "";
  if (!/^(?:https:\/\/|ssh:\/\/|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:)/.test(url)) return "";
  return redact(url.replace(/^(https:\/\/)[^/@]*@/, "$1").replace(/[?#].*$/, ""));
}

function listBranches(ctx, repo, seats) {
  const rows = gitText(ctx, repo.root, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"]).split("\n").filter(Boolean)
    .map(line => ({ sha: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) }));
  return rows.map(row => ({ ...row, seat: seats.has(row.name) || row.name.startsWith("seat/") }));
}

/** Everything a snapshot holds, read into the private store. */
function readProject(ctx, side, repo, state) {
  const heads = [repo.root, ...repo.worktrees].map(root => ({ root, sha: gitText(ctx, root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { soft: true }),
    branch: gitText(ctx, root, ["symbolic-ref", "-q", "--short", "HEAD"], { soft: true }) }));
  const all = listBranches(ctx, repo, new Set(heads.slice(1).map(row => row.branch).filter(Boolean)));
  const tips = [...new Set([...all.map(row => row.sha), ...heads.map(row => row.sha).filter(Boolean)])];
  const scan = scanCommits(ctx, repo, tips, state.sharedTips ?? []);
  const cache = { old: asRecord(state.files) ?? {}, next: {} };
  const read = root => {
    const one = { old: asRecord(cache.old[root]) ?? {}, next: {} };
    const result = readCheckout(ctx, side, repo, root, scan, { cache: one });
    cache.next[root] = one.next;
    return result;
  };
  const main = read(repo.root);
  const notes = omissions(ctx, main), worktrees = [], held = [];
  const hold = (branch, commits, why) => held.push({ branch: "a held branch", commits, path: safeText(why.path), reason: why.reason });
  if (main.branch && (!safeBranch(main.branch) || safeText(main.branch) !== main.branch)) {
    hold("the current branch", 0, { path: "the branch", reason: "its name cannot travel. Saved without the branch name" });
    if (!main.head) throw new CarryStop("error", "cannot safely name this unborn branch");
    main.branch = null;
  }
  if (main.held) { hold(main.branch ?? "the current commit", main.held, main.heldWhy); main.branch = null; }
  for (const root of repo.worktrees) {
    try {
      const tree = read(root);
      const name = tree.held ? "held-worktree" : safeText(root.split("/").at(-1));
      notes.push(...omissions(ctx, tree).map(note => name + " " + note));
      if (tree.branch && (!safeBranch(tree.branch) || safeText(tree.branch) !== tree.branch)) {
        hold("a worktree branch", 0, { path: "the branch", reason: "its name cannot be carried" });
        tree.branch = null;
      }
      const loose = !tree.branch && scan.parents.has(tree.head);
      if (tree.held) { hold(tree.branch ?? root, tree.held, tree.heldWhy); tree.branch = null; }
      if (tree.dirty || loose || tree.held) worktrees.push({ ...tree, name });
      main.skipped.push(...tree.skipped.map(row => ({ ...row, path: `${name}: ${row.path}` })));
    } catch (error) {
      if (!(error instanceof CarryStop) || error.kind !== "skip") throw error;
      remaining(ctx);
      notes.push(`edits in worktree ${safeText(root.split("/").at(-1))} were not saved this time: ${error.message}`);
    }
  }
  const branches = [];
  for (const row of all) {
    const isHead = row.name === main.branch;
    if (!isHead && !row.seat && !scan.parents.has(row.sha)) continue;
    const clear = clearCommit(scan, row.sha);
    const odd = !safeBranch(row.name) ? "its name cannot be carried" : contentReason("", Buffer.from(row.name)) && "its name seems to hold a secret";
    if (odd) {
      if (isHead) throw new CarryStop("error", `the current branch cannot be saved: ${odd}`);
      hold("a held branch", 0, { path: "the branch", reason: odd });
    } else if (isHead ? clear.sha : !clear.held) branches.push({ name: row.name, sha: clear.sha, seat: row.seat });
    else if (!isHead && !worktrees.some(tree => tree.branch === row.name)) hold(row.name, clear.held, clear.why);
  }
  main.skipped = main.skipped.map(row => ({ ...row, path: safeText(row.path) }));
  return { main, worktrees, branches, held, notes, cache, scan };
}

function commitState(ctx, side, state) {
  const commit = (tree, parent, message) => sideText(ctx, side, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message]);
  const indexCommit = commit(state.index, state.head, "trantor carry: staged changes");
  return { head: state.head, index: state.index, work: state.work, indexCommit, workCommit: commit(state.work, indexCommit, "trantor carry: files on disk") };
}

function countAhead(ctx, repo, branches) {
  return branches.map((row, at) => ({ ...row, ahead: at < 100 ? Number(gitText(ctx, repo.root, ["rev-list", "--count", row.sha, "--not", "--remotes"])) : null }));
}

function pushedBase(ctx, repo, main) {
  if (!main.head) return null;
  for (const ref of ["@{upstream}", "refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
    const base = gitText(ctx, repo.root, ["merge-base", main.head, ref], { soft: true });
    if (base) return base;
  }
  return null;
}

function buildSnapshot(ctx, side, repo, facts) {
  const { main, project, machine } = facts;
  const branches = countAhead(ctx, repo, facts.branches);
  const manifest = {
    schema: SCHEMA_VERSION, id: facts.id, lineage: facts.lineage, project, machine, time: new Date().toISOString(),
    branch: main.branch, base: facts.base, deleted: facts.deleted, flags: main.flags.filter(row => safeText(row.path) === row.path),
    ahead: main.head ? Number(gitText(ctx, repo.root, ["rev-list", "--count", main.head, "--not", "--remotes"])) : 0,
    ...commitState(ctx, side, main), dirty: main.counts, branches,
    worktrees: facts.worktrees.map(tree => ({ name: tree.name, branch: tree.branch, ...commitState(ctx, side, tree) })),
    skipped: main.skipped.slice(0, 1000), skippedCount: main.skipped.length, held: facts.held, submodules: main.submodules,
    lfsFiles: git(ctx, repo.root, ["ls-files", "-z", "--", ":(top,attr:filter=lfs)"]).toString("latin1").split("\0").length - 1,
    origin: safeText(originAddress(ctx, repo)), handoff: facts.handoff, session: facts.session, cards: facts.cards,
  };
  const raw = JSON.stringify(manifest, null, 1);
  if (contentReason("", Buffer.from(raw))) throw new CarryStop("error", "snapshot metadata contains a possible secret. Nothing sent");
  parseManifest(raw, project, machine);
  const blob = sideText(ctx, side, ["hash-object", "-w", "--stdin"], { input: raw });
  const tree = sideText(ctx, side, ["mktree"], { input: `100644 blob ${blob}\tmanifest.json\n` });
  const prefix = machineRef(machine);
  // Branch refs are numbered by hash: names that differ only in case, or a and a/b, must not collide on the remote.
  const short = name => createHash("sha256").update(name).digest("hex").slice(0, 20);
  const refs = new Map([[`${prefix}/manifest`, sideText(ctx, side, ["commit-tree", tree, "-m", "trantor carry: manifest"])], [`${prefix}/work`, manifest.workCommit]]);
  if (manifest.head) refs.set(`${prefix}/head`, manifest.head);
  for (const row of branches) refs.set(`${prefix}/branch/${short(row.name)}`, row.sha);
  manifest.worktrees.forEach((row, at) => refs.set(`${prefix}/worktree/${at + 1}`, row.workCommit));
  replaceRefs(ctx, side, prefix, refs);
  verifySnapshot(ctx, side, prefix, manifest);
  return { manifest, refs, manifestSha: refs.get(`${prefix}/manifest`) };
}

/** The only push carry ever makes: its own refs, to a checked address, with no user config in play. */
function pushSnapshot(ctx, side, remote, machine, { refs, previous, roots, intend }) {
  const prefix = machineRef(machine);
  const send = changes => {
    const leases = [...changes.keys()].map(ref => `--force-with-lease=${ref}:${previous.get(ref) ?? ""}`);
    const specs = [...changes].map(([ref, sha]) => `${sha}:${ref}`);
    const intended = new Map(previous);
    for (const [ref, sha] of changes) { if (sha) intended.set(ref, sha); else intended.delete(ref); }
    intend(Object.fromEntries(intended));
    sideGit(ctx, side, ["push", "--quiet", "--atomic", "--no-verify", ...leases, "--no-follow-tags", "--recurse-submodules=no", "--", remote.url, ...specs]);
  };
  for (const sha of roots) {
    const ref = prefix + "/root";
    send(new Map([[ref, sha]]));
    previous.set(ref, sha);
  }
  const changes = new Map(refs);
  for (const ref of previous.keys()) if (!changes.has(ref)) changes.set(ref, "");
  send(changes);
}

function tidyStore(ctx, side, state) {
  if (Date.now() - (state.tidiedAt ?? 0) < DAY) return state.tidiedAt;
  sideGit(ctx, side, ["gc", "--quiet", "--prune=now"], { soft: true });
  return Date.now();
}

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Saves one project's unfinished work. The first save sends all history, so it gets longer.
 * Returns { project, status: "saved" | "unchanged" | "skipped" | "error", message, ... }.
 */
export async function saveCarry({ project, dir = "", env = process.env, cards = [], force = false, timeoutMs, resolveName } = {}) {
  return guarded(env, project, async () => {
    const state = readState(env, project);
    const remote = remoteFor(env, project), machine = carryMachine(env);
    const ready = state.remote === remote.url && !!state.savedAt;
    const ctx = context(env, timeoutMs ?? (ready ? 90 : 900) * SECOND);
    const repo = openRepo(ctx, dir || localCheckoutFor(project, process.cwd(), env));
    if (!repo) throw new CarryStop("error", "there is no git checkout of this project here");
    if (gitText(ctx, repo.root, ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"], { soft: true })) {
      throw new CarryStop("error", "this is a partial clone, which carry cannot save; fetch the full history first");
    }
    const side = openStore(ctx, project, { repo });
    const read = readProject(ctx, side, repo, state);
    const id = stateId(read.main);
    const facts = { ...read, project, machine, id, handoff: newestHandoff(env, project),
      session: safeText(readOrchSessionRecord(project, join(busDirFor(env), "orch-sessions.txt"))?.id ?? ""), cards: [...new Set(cards)].sort((a, b) => a - b) };
    if (gitText(ctx, repo.root, ["ls-files", "-z", "--", ":(top,attr:filter=lfs)"])) {
      facts.notes.push("Unpushed Git LFS objects stay on this machine. Only the pointers travel");
    }
    const trees = tree => [tree.name, tree.branch, tree.head, tree.index, tree.work];
    const key = createHash("sha256").update(JSON.stringify([remote.url, id, machine, facts.main.flags, facts.branches, facts.worktrees.map(trees), facts.held, facts.main.skipped,
      facts.main.submodules, facts.handoff, facts.session, facts.cards])).digest("hex");
    const next = { ...state, files: read.cache.next, checkedAt: new Date().toISOString(), root: repo.root };
    const shared = { project, id, skipped: facts.main.skipped, held: facts.held, notes: facts.notes, remote: remote.url };
    await requireNotProjectRemote(ctx, repo, remote, await requirePrivateHost(ctx, remote, resolveName), resolveName);
    const prefix = machineRef(machine);
    let previous = listRemote(ctx, remote, prefix + "/*");
    if (!previous) {
      createRemote(ctx, remote, side.format);
      previous = listRemote(ctx, remote, prefix + "/*");
    }
    if (!previous) throw new CarryStop("skip", "the carry remote did not answer");
    const records = { ...(state.remotes ?? {}) };
    const history = records[remote.url] ?? (ready && machine === state.machine ? { refs: state.refs } : {});
    const same = refs => previous.size === Object.keys(refs ?? {}).length && [...previous].every(([ref, sha]) => refs?.[ref] === sha);
    const adopted = !!history.pending && same(history.pending);
    if (adopted) history.refs = history.pending;
    if (previous.size && !same(history.refs)) {
      throw new CarryStop("error", `remote refs changed in namespace ${machine}; they no longer match this installation. Keep them and save to a separate vault with: trantor config set projects.${project}.carryRemote ${remote.url.slice(0, -4)}-${machine}.git`);
    }
    records[remote.url] = { refs: Object.fromEntries(previous) };
    next.remotes = records;
    if (previous.size && ready && !force && !adopted && state.key === key) {
      writeState(env, project, next);
      return { ...shared, status: "unchanged", savedAt: state.savedAt, message: "nothing changed since the last save" };
    }
    facts.lineage = [...new Set([...(state.stateId && state.stateId !== id ? [state.stateId] : []), ...(state.lineage ?? [])])].filter(old => old !== id).slice(0, LINEAGE);
    facts.base = pushedBase(ctx, repo, facts.main);
    facts.deleted = deletions(ctx, side, facts.main, state, facts.base);
    const { manifest, manifestSha, refs } = buildSnapshot(ctx, side, repo, facts);
    const shallow = shallowOf(side.dir).sort().join();
    const roots = shallow && (!previous.size || state.shallow !== shallow) ? [...new Set([manifest.workCommit, ...manifest.branches.map(row => row.sha), ...manifest.worktrees.map(row => row.workCommit)])] : [];
    pushSnapshot(ctx, side, remote, machine, { previous, roots, refs, intend: pending => {
      records[remote.url].pending = pending;
      writeState(env, project, { ...state, remotes: records });
    } });
    records[remote.url] = { refs: Object.fromEntries(refs) };
    const clean = [...facts.branches.map(row => row.sha), facts.main.head, ...facts.worktrees.map(tree => tree.head)];
    Object.assign(next, { key, deleted: facts.deleted, work: manifest.work, refs: Object.fromEntries(refs), stateId: id, lineage: facts.lineage, machine, remote: remote.url, savedAt: manifest.time, manifestSha, shallow, skippedCount: facts.main.skipped.length,
      sharedTips: [...new Set(clean.filter(Boolean))] });
    writeState(env, project, next);
    writeState(env, project, { ...next, tidiedAt: tidyStore(ctx, side, next) });
    const { staged, unstaged, untracked } = manifest.dirty;
    return { ...shared, status: "saved", savedAt: manifest.time, manifest,
      message: `saved ${manifest.branch ?? "a detached commit"} with ${plural(manifest.ahead, "commit")} not pushed and ${plural(staged + unstaged + untracked, "changed file")}` };
  }, dir);
}

function decisions(result, manifest) {
  const list = [];
  if (result.outcome === "branched") list.push(`${result.reason}. The work from ${manifest.machine} is under ${result.branch} in the carry store. Your checkout was left alone.`);
  for (const row of result.parked.filter(entry => !entry.edits)) list.push(`branch ${row.from} is different on both machines. The incoming one is on ${row.branch}.`);
  return list;
}

function pickSnapshot(found, self, from, hasCheckout) {
  if (found === null) throw new CarryStop("skip", "the carry remote did not answer");
  const usable = found.filter(row => row.manifest);
  if (from) {
    const matches = found.filter(entry => labelOf(entry.machine) === from);
    if (matches.length > 1) throw new CarryStop("error", "multiple machines use that label. Use the full name from carry status");
    const row = found.find(entry => entry.machine === from) ?? matches[0];
    if (!row) throw new CarryStop("error", `there is no snapshot from ${from}`);
    if (!row.manifest) throw new CarryStop("error", row.problem);
    return row;
  }
  const row = usable.find(entry => !hasCheckout || entry.machine !== self) ?? usable[0];
  if (!row) throw new CarryStop("error", found[0]?.problem ?? "there is no snapshot of this project yet");
  return row;
}

/**
 * Restores the newest snapshot from another machine, or the one named by `from`.
 * Returns { project, status: "restored" | "already" | "decision" | "skipped" | "error", message, decisions, ... }.
 */
export async function restoreCarry({ project, dir = "", from = "", env = process.env, timeoutMs = 900 * SECOND, resolveName } = {}) {
  const ctx = context(env, timeoutMs);
  const row = await guarded(env, project, async () => {
    const remote = remoteFor(env, project), self = carryMachine(env);
    await requirePrivateHost(ctx, remote, resolveName);
    const place = dir || localCheckoutFor(project, process.cwd(), env) || join(devRootFor(env), project);
    let repo = openRepo(ctx, place);
    // A folder inside some other checkout is not a checkout of this project.
    if (repo && !existsSync(join(place, ".git"))) repo = null;
    const remoteRefs = listRemote(ctx, remote, "refs/trantor/carry/*/manifest");
    const format = [...(remoteRefs?.values() ?? [])].some(sha => sha.length === 64) ? "sha256" : "sha1";
    let side = openStore(ctx, project, { repo, format });
    const { machine } = pickSnapshot(listSnapshots(ctx, side, remote, project), self, from, !!repo);
    if (repo && machine === self) return { project, status: "already", from: machine, dir: repo.root, decisions: [], message: "that snapshot was made here, so there is nothing to restore" };
    const fresh = !repo;
    if (fresh) {
      prepareFolder(ctx, place, side.format);
      repo = openRepo(ctx, place);
      side = openStore(ctx, project, { repo });
    }
    const snapshot = fetchSnapshot(ctx, side, remote, project, machine);
    const { manifest } = snapshot;
    const state = readState(env, project);
    // Commits already on the carry remote do not need checking again on the way back.
    const sharedTips = [...new Set([...(state.sharedTips ?? []), manifest.head, ...manifest.branches.map(row => row.sha)].filter(Boolean))];
    const read = ours => {
      const tip = gitText(ctx, repo.root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { soft: true });
      const mine = readCheckout(ctx, side, repo, repo.root, scanCommits(ctx, repo, tip ? [tip] : [], sharedTips), { ours });
      return { ...mine, id: stateId(mine) };
    };
    const onApply = (mine, stamp, dir, paths) => archive(ctx, side, dir, mine, paths);
    const result = applySnapshot(ctx, side, repo, snapshot, { fresh, read, onApply });
    const applied = result.outcome === "restored" || (result.outcome === "already" && manifest.id === read(false).id);
    if (applied) sideGit(ctx, side, ["update-ref", "refs/trantor/baseline", manifest.workCommit]);
    writeState(env, project, { ...state, root: repo.root, sharedTips,
      work: applied ? manifest.work : state.work, deleted: applied ? manifest.deleted : state.deleted, restoredAt: new Date().toISOString(), restoredFrom: machine,
      lineage: applied ? [...new Set([manifest.id, ...manifest.lineage])].slice(0, LINEAGE) : state.lineage ?? [], stateId: applied ? manifest.id : state.stateId });
    // Everything needed is in the checkout now, and refs left here could go stale later.
    for (const prefix of ["incoming", "seen"]) replaceRefs(ctx, side, `refs/trantor/${prefix}`, new Map());
    const open = decisions(result, manifest);
    const notes = result.parked.filter(row => row.edits).map(row => `unfinished edits from ${row.from} are under ${row.branch}`);
    for (const ref of result.created) notes.push(`branch ${ref.from} is available under ${ref.branch}`);
    if (result.outcome === "branched" || result.parked.length || result.created.length) notes.push(`Incoming refs are stored in ${side.dir}`);
    if (ctx.recovery) notes.push(ctx.recovery);
    notes.push(...(ctx.omitted ?? []));
    if (manifest.submodules.length) notes.push(`${plural(manifest.submodules.length, "submodule")} recorded but not fetched; run git submodule update --init`);
    if (manifest.lfsFiles) notes.push(`${plural(manifest.lfsFiles, "large file")} came as Git LFS pointers; run git lfs pull once the project's remote is set`);
    if (fresh && manifest.origin) notes.push(`this new checkout has no origin; on ${machine} it is ${manifest.origin}`);
    const said = { restored: `restored the work ${machine} saved`, already: `the work from ${machine} is already here`, branched: `kept the work from ${machine} under a private ref` };
    return { project, status: open.length ? "decision" : result.outcome, outcome: result.outcome, message: said[result.outcome], from: machine, dir: repo.root, savedAt: manifest.time,
      verified: result.outcome === "restored", store: side.dir, decisions: open, notes, created: result.created, branch: result.branch ?? manifest.branch, skipped: manifest.skipped, held: manifest.held,
      origin: manifest.origin, handoff: manifest.handoff, session: manifest.session, cards: manifest.cards };
  }, dir);
  if (ctx.incoming) row.incoming = ctx.incoming;
  if (ctx.backup) {
    row.backup = describeBackup(project, ctx.backup);
    row.message += `. Backup in ${ctx.backup}. Recover with ${row.backup.command}`;
  }
  return row;
}

export async function carryBackups({ project, env = process.env, id = "", remove = "", timeoutMs = 900 * SECOND }) {
  return guarded(env, project, () => backups(context(env, timeoutMs), project, id, remove));
}

/** When a project was last saved, where to, and whether the remote still has it. */
export async function carryStatus({ project, env = process.env, timeoutMs = 30 * SECOND, resolveName } = {}) {
  return guarded(env, project, async () => {
    const state = readState(env, project), self = carryMachine(env);
    const row = { project, status: "ok", machine: self, savedAt: state.savedAt ?? null, checkedAt: state.checkedAt ?? null, remote: state.remote ?? null, restorable: false, others: [] };
    try {
      const remote = remoteFor(env, project), ctx = context(env, timeoutMs);
      row.remote = remote.url;
      await requirePrivateHost(ctx, remote, resolveName);
      const refs = listRemote(ctx, remote, "refs/trantor/carry/*/manifest");
      if (refs === null) return { ...row, message: state.savedAt ? "saved, but the carry remote did not answer" : "the carry remote did not answer, or nothing was saved yet" };
      const format = [...refs.values()].some(sha => sha.length === 64) ? "sha256" : "sha1";
      const side = openStore(ctx, project, { repo: openRepo(ctx, checkoutFor(project, env)), format });
      const found = listSnapshots(ctx, side, remote, project);
      for (const entry of found ?? []) {
        if (!entry.manifest) continue;
        try { entry.manifest = fetchSnapshot(ctx, side, remote, project, entry.machine).manifest; }
        catch (error) { entry.manifest = null; entry.problem = error.message; }
      }
      row.others = (found ?? []).filter(entry => entry.machine !== self).map(entry => ({ machine: entry.machine, savedAt: entry.manifest?.time ?? null, id: entry.manifest?.id ?? null,
        branch: entry.manifest?.branch ?? null, restorable: !!entry.manifest, problem: entry.problem ?? "" }));
      const there = refs.get(`${machineRef(self)}/manifest`);
      row.restorable = !!found?.some(entry => entry.machine === self && entry.manifest) && !!there && there === state.manifestSha && state.remote === remote.url;
      const message = row.restorable ? "saved and ready to restore" : !state.savedAt ? "never saved from this machine" : there ? "the remote holds a different snapshot than the last save here" : "the remote no longer has this snapshot";
      return { ...row, message };
    } catch (error) { return { ...row, status: "error", message: failure(project, error).message }; }
  });
}

/** Projects carry already knows, or that have a seat or an orchestrator session and a checkout here. */
export function carryProjects(env = process.env) {
  const names = new Set([...savedProjects(env), ...Object.keys(asRecord(readConfig(env).seats) ?? {})]);
  try { for (const line of readFileSync(join(busDirFor(env), "orch-sessions.txt"), "utf8").split("\n")) names.add(line.split("\t")[0]); } catch { /* no sessions yet */ }
  return [...names].filter(name => isProjectId(name)).sort();
}
export const hasCheckout = (project, env = process.env) => !!checkoutFor(project, env);
