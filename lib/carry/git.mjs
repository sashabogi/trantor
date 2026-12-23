// #17754: every git call carry makes. Argument arrays only, one deadline, and an environment the
import { spawnSync } from "node:child_process";
import { accessSync, constants, closeSync, fsyncSync, openSync, realpathSync } from "node:fs";
import { redact } from "../scrub.mjs";
import { gitProcess } from "./process.mjs";
import { join } from "node:path";
export class CarryStop extends Error { constructor(kind, message) {
  super(message);
  this.kind = kind; } }
const KEEP_GIT_ENV = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CEILING_DIRECTORIES", "GIT_EXEC_PATH"]);
const QUIET = ["core.fsync=all", "core.fsmonitor=false", "core.hooksPath=/dev/null", "core.untrackedCache=false", "core.splitIndex=false",
  "core.protectHFS=true", "core.protectNTFS=true", "core.logAllRefUpdates=false", "gc.auto=0", "maintenance.auto=false"];
function gitEnv(env, extra, isolated) {
  const out = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_") || KEEP_GIT_ENV.has(key)));
  Object.assign(out, {
    LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_LFS_SKIP_SMUDGE: "1", GIT_AUTHOR_NAME:
      "trantor carry", GIT_AUTHOR_EMAIL: "carry@example.invalid",
    GIT_COMMITTER_NAME: "trantor carry", GIT_COMMITTER_EMAIL: "carry@example.invalid", GIT_SSH_COMMAND:
      "ssh -o BatchMode=yes -o ConnectTimeout=10", });
  if (isolated) Object.assign(out, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  return Object.assign(out, extra); }
export function remaining(ctx) {
  const left = ctx.deadline - Date.now();
  if (left <= 0) throw new CarryStop("skip", "ran out of time; the next run starts over");
  return left; }
const binaries = new Map();
export function gitBinary(env, platform = process.platform) {
  const key = JSON.stringify([env.PATH, env.DEVELOPER_DIR, platform]);
  if (binaries.has(key)) return binaries.get(key);
  let binary = 'git';
  for (const dir of (env.PATH ?? '/usr/bin:/bin').split(':')) {
    try {
      accessSync(join(dir, 'git'), constants.X_OK);
      binary = realpathSync(join(dir, 'git'));
      break;
    } catch { /* next PATH entry */ }
  }
  if (platform === 'darwin' && binary === '/usr/bin/git') {
    const found = spawnSync('/usr/bin/xcrun', ['--find', 'git'], {env, encoding: 'utf8', timeout: 5000});
    if (found.status === 0 && found.stdout.trim()) binary = found.stdout.trim(); }
  binaries.set(key, binary);
  return binary; }
export function runBounded(ctx, command, args, { env = ctx.env, input, stdio, cwd, journal } = {}) {
  const result = (command === 'git' ? gitProcess.spawnSync : spawnSync)(command === 'git' ? gitBinary(env) : command, args, {
    cwd, env, input, stdio, journal, timeout: remaining(ctx), maxBuffer: 1024 * 1024 * 1024, });
  if (result.error?.code === "ETIMEDOUT") throw new CarryStop("skip", "ran out of time; the next run starts over");
  if (result.error) throw new CarryStop("error", `could not run ${command}: ${result.error.message}`);
  return result; }
export function git(ctx, dir, args, { input, env = {}, isolated = false, soft = false, stdio, track = false } = {}) {
  const flags = QUIET.flatMap(value => ["-c", value]), result = runBounded(ctx, "git", ["-C", dir, ...flags, ...args], { env: gitEnv(
    ctx.env, env, isolated), input, stdio, journal: track ? ctx.journal : null });
  if (result.status === 0) return result.stdout ?? Buffer.alloc(0);
  if (soft) return null;
  const lines = redact(String(result.stderr || "")).trim().split("\n").filter(line => !line.startsWith("hint:"));
  throw new CarryStop("error", `git ${args.find(arg => /^[a-z]/.test(arg) && !arg.includes("="))} failed: ${lines.slice(-3).join(" ") ||
    `exit ${result.status}`}`); }
export const gitText = (ctx, dir, args, options) => {
  const out = git(ctx, dir, args, options);
  return out === null ? null : out.toString("utf8").trim(); };
export const gitList = (ctx, dir, args, options) => {
  const out = git(ctx, dir, args, options);
  return out === null ? null : out.toString("latin1").split("\0").filter(Boolean); };
export const bytes = path => Buffer.from(path, "latin1");
export const shown = path => bytes(path).toString("utf8");
export const onDisk = (root, path) => Buffer.concat([Buffer.from(`${root}/`), bytes(path)]);
export const isAncestor = (ctx, dir, old, next, options = {}) =>
  old === next || git(ctx, dir, ["merge-base", "--is-ancestor", old, next], { ...options, soft: true }) !== null;
export function parseRaw(tokens) {
  const rows = [];
  let commit = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith(":")) {
      commit = token.trim();
      continue; }
    const parents = /^:+/.exec(token)[0].length, fields = token.slice(parents).split(" ");
    rows.push({ commit, mode: fields[parents], oid: fields[2 * parents + 1], status: fields.at(-1), path: tokens[++i] }); }
  return rows; }
const BATCH_BYTES = 64 * 1024 * 1024;
export function readBlobs(ctx, dir, oids, { maxBytes = Infinity, onBlob, onLarge, env, isolated }) {
  const unique = [...new Set(oids)];
  if (!unique.length) return;
  const sizes = git(ctx, dir, ["cat-file", "--batch-check"], { input: `${unique.join("\n")}\n`, env, isolated }).toString().trim().split(
    "\n");
  let batch = [], total = 0;
  const flush = () => {
    if (!batch.length) return;
    const out = git(ctx, dir, ["cat-file", "--batch"], { input: `${batch.join("\n")}\n`, env, isolated });
    for (let at = 0; at < out.length;) {
      const end = out.indexOf(10, at), [oid, , size] = out.toString("latin1", at, end).split(" ");
      onBlob(oid, out.subarray(end + 1, end + 1 + Number(size)));
      at = end + 2 + Number(size); }
    batch = [];
    total = 0;
  };
  for (const line of sizes) {
    const [oid, type, size] = line.split(" ");
    if (type !== "blob") throw new CarryStop("error", `git object ${oid.slice(0, 12)} is missing here`);
    if (Number(size) > maxBytes) {
      onLarge(oid, Number(size));
      continue;
    }
    if (total + Number(size) > BATCH_BYTES) flush();
    batch.push(oid);
    total += Number(size);
  }
  flush();
}
export function syncFolder(path) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally {
    closeSync(fd); }
}
