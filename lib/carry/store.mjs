// #17754: carry keeps its objects, refs and notes under the bus folder, so the user's repo is only read.
import { hostname } from "node:os";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { asRecord } from "../decode.mjs";
import { busDirFor } from "../project.mjs";
import { CarryStop, git, gitText, syncFolder } from "./git.mjs";

export const carryDir = env => join(busDirFor(env), "carry");
const startOf = pid => {
  try {
    if (process.platform === 'linux') return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ')[19];
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 2000 }).trim();
  } catch { return null; }
};
const alive = holder => {
  try {
    const record = asRecord(JSON.parse(holder));
    if (!record || !Number.isSafeInteger(record.pid) || record.pid < 1 || !record.host) return false;
    return record.host !== hostname() || (!!record.start && startOf(record.pid) === record.start);
  } catch { return false; }
};

/** One carry run per project. Returns the release function, or null while another run holds it. */
export function lockProject(env, project) {
  mkdirSync(carryDir(env), { recursive: true, mode: 0o700 });
  const path = join(carryDir(env), `${project}.lock`);
  const mine = `${path}.${randomUUID()}`;
  writeFileSync(mine, JSON.stringify({ pid: process.pid, start: startOf(process.pid), host: hostname() }), { mode: 0o600, flush: true });
  const take = () => { try { linkSync(mine, path); return true; } catch (error) { if (error.code === "EEXIST") return false; throw error; } };
  try {
    if (!take()) {
      let holder = "";
      try { holder = readFileSync(path, "utf8"); } catch { /* released just now */ }
      if (holder && alive(holder)) return null;
      // Move the dead lock aside first; if a new run took it in between, put that one back.
      const aside = `${mine}.old`;
      try { renameSync(path, aside); } catch { /* released just now */ }
      if (existsSync(aside) && readFileSync(aside, "utf8") !== holder) { try { linkSync(aside, path); } catch { /* already held again */ } }
      rmSync(aside, { force: true });
      if (!take()) return null;
    }
  } finally { rmSync(mine, { force: true }); }
  return () => rmSync(path, { force: true });
}

const statePath = (env, project) => join(carryDir(env), `${project}.json`);
export function readState(env, project) {
  try { return asRecord(JSON.parse(readFileSync(statePath(env, project), "utf8"))) ?? {}; } catch { return {}; }
}
export function writeState(env, project, state) {
  const temp = `${statePath(env, project)}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flush: true });
  renameSync(temp, statePath(env, project));
  syncFolder(carryDir(env));
}
export function savedProjects(env) {
  try { return readdirSync(carryDir(env)).filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)); } catch { return []; }
}

/** The checkout's main folder and git folder, or null when `dir` is not in a git checkout. */
export function openRepo(ctx, dir) {
  const top = existsSync(dir) ? gitText(ctx, dir, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-object-format", "--is-shallow-repository"], { soft: true }) : null;
  if (!top) return null;
  const [common, format, shallow] = top.split("\n");
  // -z needs git 2.36, and older servers are still around.
  const list = git(ctx, dir, ["worktree", "list", "--porcelain", "-z"], { soft: true })?.toString().split("\0\0")
    .map(block => block.split("\0")) ?? gitText(ctx, dir, ["worktree", "list", "--porcelain"]).split("\n\n").map(block => block.split("\n"));
  const trees = list.map(lines => ({
    root: lines.find(line => line.startsWith("worktree "))?.slice(9), bare: lines.includes("bare"), gone: lines.some(line => line.startsWith("prunable")),
  })).filter(tree => tree.root && !tree.gone && existsSync(tree.root));
  const main = trees[0];
  if (!main || main.bare) return null;
  return { root: main.root, common, format, shallow: shallow === "true", worktrees: trees.slice(1).map(tree => tree.root) };
}

const readShallow = path => { try { return readFileSync(path, "utf8").split("\n").filter(Boolean); } catch { return []; } };
export const shallowOf = dir => readShallow(join(dir, "shallow"));
export function writeShallow(dir, lines) {
  if (lines.length) writeFileSync(join(dir, "shallow"), `${[...new Set(lines)].join("\n")}\n`);
  else rmSync(join(dir, "shallow"), { force: true });
}

/** Sets a store that lost its borrowed objects aside; the next open starts a new one. */
export function retireStore(env, project) {
  const dir = join(carryDir(env), `${project}.git`);
  if (!existsSync(dir)) return;
  renameSync(dir, `${dir}.old-${randomUUID()}`);
}

const alternatesOf = dir => { try { return readFileSync(join(dir, "objects", "info", "alternates"), "utf8").split("\n").filter(Boolean); } catch { return []; } };
const plainAlternate = line => { try { return line.startsWith('"') ? JSON.parse(line) : line; } catch { return line; } };

/** The private object store for a project. It borrows the checkout's objects and never writes there. */
export function openStore(ctx, project, { repo = null, format = "sha1" } = {}) {
  const dir = join(carryDir(ctx.env), `${project}.git`);
  const want = repo?.format ?? format;
  // The checkout was moved or deleted, and the objects this store borrowed went with it.
  if (alternatesOf(dir).some(line => !existsSync(plainAlternate(line)))) retireStore(ctx.env, project);
  const has = existsSync(join(dir, "HEAD")) ? gitText(ctx, dir, ["rev-parse", "--show-object-format"], { isolated: true, soft: true }) : "";
  if (has !== want) {
    if (has) throw new CarryStop("error", `${dir} uses another git object format; move it away and run again`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    git(ctx, "/", ["init", "--bare", "--quiet", "--template=", `--object-format=${want}`, dir], { isolated: true });
    chmodSync(dir, 0o700);
  }
  mkdirSync(join(dir, "objects", "info"), { recursive: true });
  if (repo) {
    const objects = join(repo.common, "objects");
    const line = /^[#"]|[\n"\\]/.test(objects) ? JSON.stringify(objects) : objects;
    writeFileSync(join(dir, "objects", "info", "alternates"), `${[...new Set([line, ...alternatesOf(dir)])].join("\n")}\n`);
    writeShallow(dir, shallowOf(repo.common));
  }
  mkdirSync(join(dir, "tmp"), { recursive: true });
  return { dir, format: want, tmp: name => join(dir, "tmp", `${name}-${randomUUID()}`) };
}

export const sideGit = (ctx, side, args, options = {}) => git(ctx, side.dir, args, { ...options, isolated: true });
export const sideText = (ctx, side, args, options = {}) => gitText(ctx, side.dir, args, { ...options, isolated: true });

/** Replaces every ref under a prefix with the given Map in one transaction. */
export function replaceRefs(ctx, side, prefix, refs) {
  const old = sideText(ctx, side, ["for-each-ref", "--format=%(refname)", `${prefix}/`]).split("\n").filter(ref => ref && !refs.has(ref));
  const lines = [...old.map(ref => `delete ${ref}`), ...[...refs].map(([ref, sha]) => `update ${ref} ${sha}`)];
  if (lines.length) sideGit(ctx, side, ["update-ref", "--stdin"], { input: `${lines.join("\n")}\n` });
}

// The label is for people. An installation keeps its own random suffix even on identical hosts.
export function installationId(env) {
  const dir = carryDir(env), file = join(dir, "installation");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!existsSync(file)) {
    const temp = file + randomUUID();
    writeFileSync(temp, randomUUID().replaceAll("-", "").slice(0, 20), { mode: 0o600, flush: true });
    try { linkSync(temp, file); syncFolder(dir); }
    catch (error) { if (error.code !== "EEXIST") throw error; }
    finally { rmSync(temp); }
  }
  const id = readFileSync(file, "utf8");
  if (!/^[0-9a-f]{20}$/.test(id)) throw new CarryStop("error", "the carry installation id is damaged");
  return id;
}
