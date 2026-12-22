// #17754: the small JSON note inside a snapshot. It comes from another machine, so nothing in it is trusted.
import { z } from "zod";
import { CarryStop, gitList } from "./git.mjs";
import { safeBranch, safePath } from "./policy.mjs";
import { listRemote, machineRef } from "./remote.mjs";
import { sideGit, sideText } from "./store.mjs";

export const SCHEMA_VERSION = 1;
export const MACHINE_NAME = /^[a-z0-9](?:[a-z0-9_-]|\.(?=[a-z0-9]))*$/;
const MAX_MANIFEST = 32 * 1024 * 1024;
const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const id = z.string().regex(/^[0-9a-f]{24}$/);
const text = z.string().max(5000);
const count = z.number().int().nonnegative();
const branch = z.string().refine(safeBranch, "unusable branch name");
const machine = z.string().max(60).regex(MACHINE_NAME);
const trees = { head: sha.nullable(), index: sha, work: sha, indexCommit: sha, workCommit: sha };
const skipped = z.object({ path: text, reason: text });
const manifestSchema = z.object({
  schema: z.literal(SCHEMA_VERSION), id, lineage: z.array(id).max(600), project: text, machine, time: z.iso.datetime(),
  branch: branch.nullable(), base: sha.nullable(), ahead: count.nullable(), ...trees,
  deleted: z.array(z.string().refine(safePath)).default([]),
  flags: z.array(z.object({ path: z.string().refine(safePath), tag: z.enum(["S", "s", "h"]) })).default([]),
  dirty: z.object({ staged: count, unstaged: count, untracked: count }),
  branches: z.array(z.object({ name: branch, sha, ahead: count.nullable(), seat: z.boolean() })).max(5000),
  worktrees: z.array(z.object({ name: text, branch: branch.nullable(), ...trees })).max(500),
  skipped: z.array(skipped).max(1000), skippedCount: count,
  held: z.array(z.object({ branch: text, commits: count, path: text, reason: text })).max(5000),
  submodules: z.array(z.object({ path: text, commit: sha, checkedOut: text.nullable() })).max(200),
  lfsFiles: count, origin: text, handoff: text, session: text, cards: z.array(count).max(500),
});

export function parseManifest(raw, project, from) {
  if (Buffer.byteLength(raw) > MAX_MANIFEST) throw new CarryStop("error", "the snapshot description is too large");
  let json;
  try { json = JSON.parse(raw); } catch { throw new CarryStop("error", "the snapshot's description is not readable"); }
  if (json?.schema > SCHEMA_VERSION) throw new CarryStop("error", "the snapshot was made by a newer Trantor; update this machine first");
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) throw new CarryStop("error", `the snapshot's description is not valid (${parsed.error.issues[0].path.join(".")})`);
  if (parsed.data.project !== project || parsed.data.machine !== from) throw new CarryStop("error", "the snapshot belongs to another project or machine");
  return parsed.data;
}

const incoming = machineName => `refs/trantor/incoming/${machineName}`;

function readManifest(ctx, side, ref, project, from) {
  const size = Number(sideText(ctx, side, ["cat-file", "-s", `${ref}:manifest.json`], { soft: true }) ?? NaN);
  if (!(size <= MAX_MANIFEST)) throw new CarryStop("error", "the snapshot's description is missing or too large");
  return parseManifest(sideGit(ctx, side, ["cat-file", "blob", `${ref}:manifest.json`]).toString(), project, from);
}

/** The snapshots a carry remote holds for this project, newest first. Bad ones come back with `problem`. */
export function listSnapshots(ctx, side, remote, project) {
  const refs = listRemote(ctx, remote, "refs/trantor/carry/*/manifest");
  if (refs === null) return null;
  const names = [...refs.keys()].map(ref => ref.split("/")[3]).filter(name => name.length <= 60 && MACHINE_NAME.test(name)).slice(0, 50);
  if (!names.length) return [];
  sideGit(ctx, side, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--", remote.url,
    ...names.map(name => `+${machineRef(name)}/manifest:refs/trantor/seen/${name}`)]);
  return names.map(name => {
    try { return { machine: name, manifest: readManifest(ctx, side, `refs/trantor/seen/${name}`, project, name) }; }
    catch (error) { return { machine: name, manifest: null, problem: error.message }; }
  }).sort((a, b) => (b.manifest?.time ?? "").localeCompare(a.manifest?.time ?? ""));
}

/** Every file in a tree, refused as a whole when one name could escape the checkout. */
export function treeEntries(ctx, side, tree) {
  const entries = new Map();
  for (const line of gitList(ctx, side.dir, ["ls-tree", "-r", "-z", "--full-tree", tree], { isolated: true })) {
    const tab = line.indexOf("\t"), path = line.slice(tab + 1);
    const [mode, , oid] = line.slice(0, tab).split(" ");
    if (!["100644", "100755", "120000", "160000"].includes(mode) || !safePath(path) || entries.has(path)) {
      throw new CarryStop("error", "the snapshot holds a file name or type that is not safe to write, so nothing was restored");
    }
    entries.set(path, { mode, oid });
  }
  for (const path of entries.keys()) {
    for (let at = path.indexOf("/"); at > 0; at = path.indexOf("/", at + 1)) {
      if (entries.has(path.slice(0, at))) throw new CarryStop("error", "the snapshot has a file inside another file, so nothing was restored");
    }
  }
  return entries;
}

function checkTrees(ctx, side, state) {
  const facts = sideText(ctx, side, ["rev-parse", `${state.indexCommit}^{tree}`, `${state.workCommit}^{tree}`, `${state.workCommit}^1`], { soft: true });
  const parent = sideText(ctx, side, ["rev-parse", "--verify", "-q", `${state.indexCommit}^1`], { soft: true });
  if (facts !== [state.index, state.work, state.indexCommit].join("\n") || (parent || null) !== state.head) {
    throw new CarryStop("error", "the snapshot does not match its own description, so nothing was restored");
  }
}

/** Fetches one machine's snapshot into the private store and checks every claim it makes. */
export function fetchSnapshot(ctx, side, remote, project, from) {
  const prefix = incoming(from);
  sideGit(ctx, side, ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--prune", "--update-shallow", "--", remote.url, `+${machineRef(from)}/*:${prefix}/*`]);
  const manifest = readManifest(ctx, side, `${prefix}/manifest`, project, from);
  return verifySnapshot(ctx, side, prefix, manifest);
}

export function verifySnapshot(ctx, side, prefix, manifest) {
  const got = new Set(sideText(ctx, side, ["for-each-ref", "--format=%(objectname)", `${prefix}/`]).split("\n"));
  const named = [manifest.head, manifest.workCommit, ...manifest.branches.map(row => row.sha), ...manifest.worktrees.map(row => row.workCommit)].filter(Boolean);
  if (named.some(commit => !got.has(commit))) throw new CarryStop("error", "the snapshot is incomplete, so nothing was restored");
  for (const state of [manifest, ...manifest.worktrees]) checkTrees(ctx, side, state);
  for (const row of manifest.worktrees) { treeEntries(ctx, side, row.index); treeEntries(ctx, side, row.work); }
  return { manifest, index: treeEntries(ctx, side, manifest.index), work: treeEntries(ctx, side, manifest.work) };
}
