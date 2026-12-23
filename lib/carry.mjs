// #17754: carry a live project's unfinished work to another machine and back, without touching what the user sees.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { asNumber, asRecord, asString } from "./decode.mjs";
import { machineLabel } from "./machine-label.mjs";
import { busDirFor, checkoutFor, devRootFor, handoffDir, hostId, isProjectId, localCheckoutFor, readConfig, readOrchSessionRecord,
  readProjectConfig } from "./project.mjs";
import { redact } from "./scrub.mjs";
import { CarryStop, git, gitText, onDisk, remaining } from "./carry/git.mjs";
import { SCHEMA_VERSION, fetchSnapshot, listSnapshots, parseManifest, treeEntries, verifySnapshot } from "./carry/manifest.mjs";
import { contentReason, refPart, safeBranch, safeText, originUrl } from "./carry/policy.mjs";
import { createRemote, listRemote, machineRef, parseRemote, requireNotProjectRemote, requirePrivateHost } from "./carry/remote.mjs";
import { applySnapshot, prepareFolder, restoreOrigin, recover, backups, keep, pruneBefore } from "./carry/restore.mjs";
import { clearCommit, omissions, readCheckout, scanCommits, stateId } from "./carry/snapshot.mjs";
import { carryDir, installationId, lockProject, openRepo, openStore, readState, replaceRefs, retireStore, savedProjects, shallowOf, sideGit,
  sideText, storageBytes, writeState } from "./carry/store.mjs";
const MB = 1024 * 1024, SECOND = 1000, LINEAGE = 500;
const ORIGIN_NOTE = "Origin left out: its address is not a supported plain HTTPS or SSH address";
export const carryMachine = (env = process.env) => refPart(safeText(machineLabel(readConfig(env)) || hostId())).slice(0,
  39) + "." + installationId(env);
const labelOf = machine => machine.replace(/\.[a-f0-9]{20}$/, "");
function context(env, timeoutMs) {
  const maxMb = asNumber(readConfig(env).carryMaxFileMb);
  return { env, deadline: Date.now() + timeoutMs, maxFile: (maxMb > 0 ? maxMb : 20) * MB, maxTotal: 500 * MB };
}
function remoteFor(env, project) {
  const own = asString(readProjectConfig(project, env).carryRemote), shared = asString(readConfig(env).carryRemote);
  if (!own && !shared) throw new CarryStop("error", "no carry remote is set; run: trantor config set carryRemote host:/path/<project>.git");
  if (!own && !shared.includes("<project>")) throw new CarryStop("error",
    "carryRemote must contain <project>, so projects do not share one repository");
  return parseRemote(own || shared, project);
}
const failure = (project, error) => ({ project, status: error.kind === "skip" ? "skipped" : error.kind === "decision" ? "decision" :
  "error", message: redact(error.message) });
async function guarded(env, project, work, dir = "", retry = true) {
  if (!isProjectId(project)) return { project, status: "error", message: "that is not a project name" };
  const finish = row => {
    const size = storageBytes(env, project);
    return { ...row, storageBytes: size, message: row.message + (size > 1073741824 ? `; carry storage is ${(size / 1073741824).toFixed(
      2)} GB. Review trantor carry backups ${project}` : "") };
  };
  let release = null;
  try {
    release = lockProject(env, project);
    if (!release) return { project, status: "skipped", message: "another carry run is working on this project" };
    const place = dir || localCheckoutFor(project, process.cwd(), env) || readState(env, project).root, recovered = recover(context(env,
      900 * SECOND), project, place);
    if (recovered) return finish(recovered);
    try { return finish(await work()); }
    catch (error) {
      if (!retry ||
        !new RegExp(
          "bad object|invalid (?:object|sha1 pointer)|object [0-9a-f]+ not found|unable to (?:read|normalize)" +
          "|did not send all|missing (?:blob|tree|commit|object)|is missing here"
        ).test(error.message)) throw error;
      retireStore(env, project);
      return finish(await work());
    }
  } catch (error) { return finish(failure(project, error)); }
  finally { release?.(); }
}
function newestHandoff(env, project) {
  try {
    const dir = env === process.env ? handoffDir() : join(busDirFor(env), "handoffs");
    return readdirSync(dir).filter(name => name.startsWith(`${project}-`) && /^\d+\.json$/.test(name.slice(project.length + 1)))
      .sort((a, b) => Number(a.slice(project.length + 1, -5)) - Number(b.slice(project.length + 1, -5))).at(-1)?.slice(0, -5) ?? "";
  } catch { return ""; }
}
function readProject(ctx, side, repo, state) {
  const all = gitText(ctx, repo.root, ["for-each-ref", "--format=%(objectname) %(refname:lstrip=2)", "refs/heads"]).split("\n").filter(
    Boolean)
    .map(line => ({ sha: line.slice(0, line.indexOf(" ")), name: line.slice(line.indexOf(" ") + 1) }));
  const roots = [repo.root, ...repo.worktrees], tips = roots.map(root => gitText(ctx, root, ["rev-parse", "--verify", "HEAD"], { soft:
    true }));
  const scan = scanCommits(ctx, repo, [...new Set([...all.map(row => row.sha), ...tips].filter(Boolean))], state.sharedTips ?? []), held = [
    ], notes = [], trees = roots.map(root => readCheckout(ctx, side, repo, root, scan));
  for (const tree of trees) {
    tree.name = safeText(tree.root.split("/").at(-1));
    notes.push(...omissions(ctx, tree));
    if (tree.held || (tree.branch && (!safeBranch(tree.branch) || safeText(tree.branch) !== tree.branch))) {
      held.push({ branch: "a held branch", commits: tree.held ?? 0, path: safeText(tree.heldWhy?.path ?? "branch"), reason:
        tree.heldWhy?.reason ?? "its name cannot travel" });
      tree.branch = null;
    }
    tree.skipped = tree.skipped.map(row => ({ ...row, path: safeText(row.path) }));
  }
  const [main, ...seats] = trees, branches = [], seatNames = new Set(seats.map(tree => tree.branch));
  for (const row of all) {
    const seat = seatNames.has(row.name) || row.name.startsWith("seat/");
    if (row.name !== main.branch && !seat && !scan.parents.has(row.sha)) continue;
    const clear = clearCommit(scan, row.sha);
    if (!safeBranch(row.name) || safeText(row.name) !== row.name || clear.held) {
      held.push({ branch: "a held branch", commits: clear.held ?? 0, path: safeText(clear.why?.path ?? "branch"), reason:
        clear.why?.reason ?? "its name cannot travel" });
    } else branches.push({ ...row, seat });
  }
  main.skipped.push(...seats.flatMap(tree => tree.skipped.map(row => ({ ...row, path: `${tree.name}: ${row.path}` }))));
  return { main, branches, held, notes, worktrees: seats.filter(tree => tree.dirty || tree.held || (!tree.branch && scan.parents.has(
    tree.head))) };
}
function commitState(ctx, side, state) {
  const commit = (tree, parent, message) => sideText(ctx, side, ["commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message]),
    indexCommit = commit(state.index, state.head, "trantor carry: staged changes");
  return { head: state.head, index: state.index, work: state.work, indexCommit, workCommit: commit(state.work, indexCommit,
    "trantor carry: files on disk") };
}
const pushedBase = (ctx, repo, main) => main.head ? ["@{upstream}", "refs/remotes/origin/HEAD", "refs/remotes/origin/main",
  "refs/remotes/origin/master"]
  .map(ref => gitText(ctx, repo.root, ["merge-base", main.head, ref], { soft: true })).find(Boolean) ?? null : null;
function buildSnapshot(ctx, side, repo, facts) {
  const { main, project, machine, noRemote } = facts;
  const excluded = noRemote ? facts.incomingTips.filter(sha => sideText(ctx, side, ["cat-file", "-t", sha], {soft: true}) === "commit")
    : ["--remotes"];
  const count = sha => sha ? Number(gitText(ctx, noRemote ? side.dir : repo.root,
    ["rev-list", "--count", sha, "--not", ...excluded], {isolated: noRemote})) : 0;
  const branches = facts.branches.map((row, at) => ({...row, ahead: at < 100 ? count(row.sha) : null})), manifest = {
    schema: SCHEMA_VERSION, id: facts.id, lineage: facts.lineage, project, machine, time: new Date().toISOString(),
    branch: main.branch, base: facts.base, deleted: facts.deleted, flags: main.flags.filter(row => safeText(row.path) === row.path),
    ahead: count(main.head), noRemote,
    ...commitState(ctx, side, main), dirty: main.counts, branches,
    worktrees: facts.worktrees.map(tree => ({ name: tree.name, branch: tree.branch, ...commitState(ctx, side, tree) })),
    skipped: main.skipped.slice(0, 1000), skippedCount: main.skipped.length, held: facts.held, submodules: main.submodules,
    lfsFiles: git(ctx, repo.root, ["ls-files", "-z", "--", ":(top,attr:filter=lfs)"]).toString("latin1").split("\0").length - 1,
    origin: facts.origin, handoff: facts.handoff, session: facts.session, cards: facts.cards,
  };
  const raw = JSON.stringify(manifest, null, 1);
  if (contentReason("", Buffer.from(raw))) throw new CarryStop("error", "snapshot metadata contains a possible secret. Nothing sent");
  parseManifest(raw, project, machine);
  const blob = sideText(ctx, side, ["hash-object", "-w", "--stdin"], { input: raw }), tree = sideText(ctx, side, ["mktree"], { input:
    `100644 blob ${blob}\tmanifest.json\n` });
  const prefix = machineRef(machine), short = name => createHash("sha256").update(name).digest("hex").slice(0, 20);
  const refs = new Map([[`${prefix}/manifest`, sideText(ctx, side, ["commit-tree", tree, "-m", "trantor carry: manifest"])], [
    `${prefix}/work`, manifest.workCommit]]);
  if (manifest.head) refs.set(`${prefix}/head`, manifest.head);
  for (const row of branches) refs.set(`${prefix}/branch/${short(row.name)}`, row.sha);
  manifest.worktrees.forEach((row, at) => refs.set(`${prefix}/worktree/${at + 1}`, row.workCommit));
  replaceRefs(ctx, side, prefix, refs);
  verifySnapshot(ctx, side, prefix, manifest);
  return { manifest, refs, manifestSha: refs.get(`${prefix}/manifest`) };
}
function pushSnapshot(ctx, side, remote, machine, { refs, previous, roots, intend }) {
  const prefix = machineRef(machine), send = changes => {
    const leases = [...changes.keys()].map(ref => `--force-with-lease=${ref}:${previous.get(ref) ?? ""}`), specs = [...changes].map(([ref,
        sha]) => `${sha}:${ref}`), intended = new Map(previous);
    for (const [ref, sha] of changes) { if (sha) intended.set(ref, sha); else
      intended.delete(ref); }
    intend(Object.fromEntries(intended));
    sideGit(ctx, side, ["push", "--quiet", "--atomic", "--no-verify", ...leases, "--no-follow-tags", "--recurse-submodules=no", "--",
      remote.url, ...specs]);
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
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
function publishSnapshot(ctx, side, repo, remote, machine, facts, state, next, shared, previous, records, key) {
  const {project, id} = facts, env = ctx.env;
  facts.lineage = [...new Set([...(state.stateId && state.stateId !== id ? [state.stateId] : []), ...(state.lineage ?? [])])].filter(old =>
    old !== id).slice(0, LINEAGE);
  facts.base = pushedBase(ctx, repo, facts.main);
  facts.deleted = [...new Set([...(state.deleted ?? []), ...(state.work ? [...treeEntries(ctx, side, state.work).keys()] : [])])].filter(
    path => !existsSync(onDisk(repo.root, path)) && !facts.main.skippedPaths.has(path));
  const { manifest, manifestSha, refs } = buildSnapshot(ctx, side, repo, facts), shallow = shallowOf(side.dir).sort().join();
  for (const mine of [facts.main, ...facts.worktrees]) keep(ctx, side, mine, "save");
  sideGit(ctx, side, ["repack", "-a", "-d"]);
  rmSync(join(side.dir, "objects", "info", "alternates"), { force: true });
  const roots = shallow && (!previous.size || state.shallow !== shallow) ? [...new Set([manifest.workCommit, ...manifest.branches.map(row =>
    row.sha), ...manifest.worktrees.map(row => row.workCommit)])] : [];
  pushSnapshot(ctx, side, remote, machine, { previous, roots, refs, intend: pending => {
    records[remote.url].pending = pending;
    writeState(env, project, { ...state, remotes: records });
  } });
  records[remote.url] = { refs: Object.fromEntries(refs) };
  const clean = [...facts.branches.map(row => row.sha), facts.main.head, ...facts.worktrees.map(tree => tree.head)];
  Object.assign(next, { key, deleted: facts.deleted, work: manifest.work, refs: Object.fromEntries(refs), stateId: id, lineage:
    facts.lineage, machine, remote: remote.url, savedAt: manifest.time, manifestSha, shallow, skippedCount: facts.main.skipped.length,
  sharedTips: [...new Set(clean.filter(Boolean))] });
  writeState(env, project, next);
  const pruned = pruneBefore(ctx, side);
  if (pruned) shared.notes.push(`Pruned ${pruned} before refs older than 14 days, keeping the newest 20`);
  const { staged, unstaged, untracked } = manifest.dirty;
  return { ...shared, status: "saved", savedAt: manifest.time, manifest,
    message: `saved ${manifest.branch ?? "a detached commit"} with ${plural(manifest.ahead, "commit")} `
      + `${manifest.noRemote ? "since the incoming snapshot; no remote set here" : "not pushed"} and ${plural(
      staged + unstaged + untracked, "changed file")}` };
}
export async function saveCarry({ project, dir = "", env = process.env, cards = [], force = false, timeoutMs, resolveName } = {}) {
  return guarded(env, project, async () => {
    const state = readState(env, project), remote = remoteFor(env, project), machine = carryMachine(env),
      ready = state.remote === remote.url && !!state.savedAt;
    const ctx = context(env, timeoutMs ?? (ready ? 90 : 900) * SECOND), repo = openRepo(ctx, dir || localCheckoutFor(project, process.cwd(),
      env));
    if (!repo) throw new CarryStop("error", "there is no git checkout of this project here");
    if (gitText(ctx, repo.root, ["config", "--get-regexp", "^(extensions\\.partialclone|remote\\..*\\.promisor)$"], { soft: true })) {
      throw new CarryStop("error", "this is a partial clone, which carry cannot save; fetch the full history first"); }
    const origin = git(ctx, repo.root, ["config", "--null", "--get", "remote.origin.url"], {soft: true})?.toString("utf8").slice(0, -1);
    const side = openStore(ctx, project, { repo }), read = readProject(ctx, side, repo, state), id = stateId(read.main), facts = { ...read,
      project, machine, id, handoff: newestHandoff(env, project),
      noRemote: !gitText(ctx, repo.root, ["remote"]),
      origin: originUrl(origin),
      incomingTips: state.incomingTips ?? (state.restoredFrom ? state.sharedTips ?? [] : []),
      session: safeText(readOrchSessionRecord(project, join(busDirFor(env), "orch-sessions.txt"))?.id ?? ""), cards: [...new Set(
        cards)].sort((a, b) => a - b) };
    if (origin && !facts.origin) facts.notes.push(ORIGIN_NOTE);
    if (gitText(ctx, repo.root, ["ls-files", "-z", "--", ":(top,attr:filter=lfs)"])) { facts.notes.push(
      "Unpushed Git LFS objects stay on this machine. Only the pointers travel"); }
    const trees = tree => [tree.name, tree.branch, tree.head, tree.index, tree.work, tree.raw];
    const key = createHash("sha256").update(JSON.stringify([remote.url, id, machine, facts.main.raw, facts.main.flags, facts.branches,
      facts.worktrees.map(trees), facts.held, facts.main.skipped,
      facts.main.submodules, facts.handoff, facts.session, facts.cards, facts.origin, facts.noRemote])).digest("hex");
    const next = { ...state, incomingTips: facts.incomingTips, checkedAt: new Date().toISOString(), root: repo.root },
      shared = { project, id, skipped: facts.main.skipped,
      held: facts.held, notes: facts.notes, remote: remote.url };
    await requireNotProjectRemote(ctx, repo, remote, await requirePrivateHost(ctx, remote, resolveName), resolveName);
    const prefix = machineRef(machine);
    let previous = listRemote(ctx, remote, prefix + "/*");
    if (!previous) {
      createRemote(ctx, remote, side.format);
      previous = listRemote(ctx, remote, prefix + "/*");
    }
    if (!previous) throw new CarryStop("skip", "the carry remote did not answer");
    const records = { ...(state.remotes ?? {}) }, history = records[remote.url] ?? (ready && machine === state.machine ? { refs:
      state.refs } : {});
    const same = refs => previous.size === Object.keys(refs ?? {}).length && [...previous].every(([ref, sha]) => refs?.[ref] === sha),
      adopted = !!history.pending && same(history.pending);
    if (adopted) history.refs = history.pending;
    if (previous.size && !same(history.refs)) {
      throw new CarryStop("error",
        `remote refs changed in namespace ${machine}; they no longer match this installation. ` +
        `Keep them and save to a separate vault with: trantor config set ` +
        `projects.${project}.carryRemote ${remote.url.slice(0, -4)}-${machine}.git`);
    }
    records[remote.url] = { refs: Object.fromEntries(previous) };
    next.remotes = records;
    if (previous.size && ready && !force && !adopted && state.key === key) {
      writeState(env, project, next);
      const pruned = pruneBefore(ctx, side);
      if (pruned) shared.notes.push(`Pruned ${pruned} before refs older than 14 days, keeping the newest 20`);
      return { ...shared, status: "unchanged", savedAt: state.savedAt, message: "nothing changed since the last save" };
    }
    return publishSnapshot(ctx, side, repo, remote, machine, facts, state, next, shared, previous, records, key);
  }, dir);
}
function decisions(result) {
  return result.parked.filter(row => !row.edits).map(row =>
    `branch ${row.from} is different on both machines. The incoming one is on ${row.branch}.`);
}
function pickSnapshot(found, self, from, hasCheckout) {
  if (found === null) throw new CarryStop("skip", "the carry remote did not answer");
  const usable = found.filter(row => row.manifest), matches = found.filter(row => labelOf(row.machine) === from);
  if (from && matches.length > 1) throw new CarryStop("error", "multiple machines use that label. Use the full name from carry status");
  const row = from ? found.find(row => row.machine === from) ?? matches[0] : usable.find(row => !hasCheckout ||
    row.machine !== self) ?? usable[0];
  if (!row?.manifest) throw new CarryStop("error", row?.problem ?? (from ? `there is no snapshot from ${from}` : found[
    0]?.problem ?? "there is no snapshot of this project yet"));
  return row;
}

export async function restoreCarry({ project, dir = "", from = "", quiet = false, env = process.env, timeoutMs = 900 * SECOND,
  resolveName } = {}) {
  const ctx = context(env, timeoutMs), row = await guarded(env, project, async () => {
    if (!quiet) throw new CarryStop("skip",
      "restore needs a quiet project; stop active agents and pass --quiet. For an interrupted restore: trantor carry recover " + project);
    const remote = remoteFor(env, project), self = carryMachine(env);
    await requirePrivateHost(ctx, remote, resolveName);
    const place = dir || localCheckoutFor(project, process.cwd(), env) || join(devRootFor(env), project);
    let repo = openRepo(ctx, place);
    if (repo && !existsSync(join(place, ".git"))) repo = null;
    const remoteRefs = listRemote(ctx, remote, "refs/trantor/carry/*/manifest"), format = [...(remoteRefs?.values() ?? [])].some(sha =>
      sha.length === 64) ? "sha256" : "sha1";
    let side = openStore(ctx, project, { repo, format });
    const { machine } = pickSnapshot(listSnapshots(ctx, side, remote, project), self, from, !!repo);
    const fresh = !repo;
    if (fresh) {
      prepareFolder(ctx, place, side.format);
      repo = openRepo(ctx, place);
      side = openStore(ctx, project, { repo });
    }
    const snapshot = fetchSnapshot(ctx, side, remote, project, machine), { manifest } = snapshot, state = readState(env, project);
    const incomingOrigin = originUrl(manifest.origin), originOmitted = manifest.origin && !incomingOrigin;
    manifest.origin = incomingOrigin;
    const sharedTips = [...new Set([...(state.sharedTips ?? []), manifest.head, ...manifest.branches.map(row => row.sha)].filter(Boolean))],
      read = ours => {
        const tip = gitText(ctx, repo.root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"], { soft: true }),
          mine = readCheckout(ctx, side,
            repo, repo.root, scanCommits(ctx, repo, tip ? [tip] : [], sharedTips), { ours });
        return { ...mine, id: stateId(mine) };
      };
    const result = applySnapshot(ctx, side, repo, snapshot, { fresh, read }), applied = result.outcome === "restored" || (
      result.outcome === "already" && manifest.id === read(false).id);
    if (applied) sideGit(ctx, side, ["update-ref", "refs/trantor/baseline", manifest.workCommit]);
    const origin = fresh ? restoreOrigin(ctx, repo.root, manifest.origin) : "";
    writeState(env, project, { ...readState(env, project), root: repo.root, sharedTips,
      incomingTips: [manifest.head, ...manifest.branches.map(row => row.sha)].filter(Boolean),
      work: applied ? manifest.work : state.work, deleted: applied ? manifest.deleted : state.deleted, restoredAt: new Date().toISOString(),
      restoredFrom: machine,
      lineage: applied ? [...new Set([manifest.id, ...manifest.lineage])].slice(0, LINEAGE) : state.lineage ?? [], stateId: applied ?
        manifest.id : state.stateId });
    const open = decisions(result), notes = [...result.parked.filter(row => row.edits).map(row =>
      `unfinished edits from ${row.from} are under ${row.branch}`),
    ...result.created.map(row => `branch ${row.from} is available under ${row.branch}`), `Incoming refs are stored in ${side.dir}`];
    if (origin) notes.push(origin);
    if (originOmitted) notes.push(ORIGIN_NOTE);
    if (manifest.submodules.length) notes.push(`${plural(manifest.submodules.length,
      "submodule")} recorded but not fetched; run git submodule update --init`);
    if (manifest.lfsFiles) notes.push("Unverified LFS filter objects stay on the saving machine");
    return { ...manifest, ...result, project, status: open.length ? "decision" : result.outcome, message:
      result.message ?? `${result.outcome}: work from ${machine}`,
    from: machine, dir: result.dir ?? repo.root, savedAt: manifest.time, verified: result.outcome === "restored", store: side.dir,
    decisions: open, notes };
  }, dir, false);
  return row;
}
export async function carryBackups({ project, env = process.env, id = "", remove = "", timeoutMs = 900 * SECOND }) { return guarded(env,
  project, () => backups(context(env, timeoutMs), project, id, remove)); }
export async function carryStatus({ project, env = process.env, timeoutMs = 30 * SECOND, resolveName } = {}) {
  return guarded(env, project, async () => {
    const state = readState(env, project), self = carryMachine(env);
    const row = { project, status: "ok", machine: self, savedAt: state.savedAt ?? null, checkedAt: state.checkedAt ?? null, remote:
      state.remote ?? null, restorable: false, others: [] };
    try {
      const remote = remoteFor(env, project), ctx = context(env, timeoutMs);
      row.remote = remote.url;
      await requirePrivateHost(ctx, remote, resolveName);
      const refs = listRemote(ctx, remote, "refs/trantor/carry/*/manifest");
      if (refs === null) return { ...row, message: state.savedAt ? "saved, but the carry remote did not answer" :
        "the carry remote did not answer, or nothing was saved yet" };
      const format = [...refs.values()].some(sha => sha.length === 64) ? "sha256" : "sha1", side = openStore(ctx, project, { repo: openRepo(
        ctx, checkoutFor(project, env)), format });
      const found = listSnapshots(ctx, side, remote, project);
      for (const entry of found ?? []) {
        if (!entry.manifest) continue;
        try { entry.manifest = fetchSnapshot(ctx, side, remote, project, entry.machine).manifest; }
        catch (error) {
          entry.manifest = null;
          entry.problem = error.message;
        }
      }
      row.others = (found ?? []).filter(entry => entry.machine !== self).map(entry => ({ machine: entry.machine, savedAt:
        entry.manifest?.time ?? null, id: entry.manifest?.id ?? null,
      branch: entry.manifest?.branch ?? null, restorable: !!entry.manifest, problem: entry.problem ?? "" }));
      const there = refs.get(`${machineRef(self)}/manifest`);
      row.restorable = !!found?.some(entry => entry.machine === self && entry.manifest) && !!there && there === state.manifestSha &&
        state.remote === remote.url;
      const message = row.restorable ? "saved and ready to restore" : !state.savedAt ? "never saved from this machine" : there ?
        "the remote holds a different snapshot than the last save here" : "the remote no longer has this snapshot";
      return { ...row, message };
    } catch (error) { return { ...row, status: "error", message: failure(project, error).message }; }
  });
}
export function carryProjects(env = process.env) {
  const names = new Set([...savedProjects(env), ...Object.keys(asRecord(readConfig(env).seats) ?? {})]);
  try { for (const line of readFileSync(join(busDirFor(env), "orch-sessions.txt"), "utf8").split("\n")) names.add(line.split("\t")[
    0]); } catch { /* no sessions yet */ }
  return [...names].filter(name => isProjectId(name)).sort();
}
export const hasCheckout = (project, env = process.env) => !!checkoutFor(project, env);
export async function recoverCarry({ project, dir = "", env = process.env } = {}) { return guarded(env, project, () => ({ project, status:
  "ok", message: "nothing to recover" }), dir); }
