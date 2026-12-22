// #17754: every git call carry makes. Argument arrays only, one deadline, and an environment the
// caller's shell cannot steer.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { redact } from "../scrub.mjs";

/** kind "skip" means try again later, "error" means someone has to look. */
export class CarryStop extends Error {
  constructor(kind, message) { super(message); this.kind = kind; }
}

const KEEP_GIT_ENV = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "GIT_CEILING_DIRECTORIES", "GIT_EXEC_PATH"]);
// Reading the user's repo must not start a daemon, run a hook, repack, or rewrite index extensions.
const QUIET = ["core.fsync=all", "core.fsmonitor=false", "core.hooksPath=/dev/null", "core.untrackedCache=false", "core.splitIndex=false",
  "core.protectHFS=true", "core.protectNTFS=true", "core.logAllRefUpdates=false", "gc.auto=0", "maintenance.auto=false"];
export const TARGET_REFLOG = ["-c", "core.logAllRefUpdates=true"];

function gitEnv(env, extra, isolated) {
  const out = Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith("GIT_") || KEEP_GIT_ENV.has(key)));
  Object.assign(out, {
    LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1", GIT_LFS_SKIP_SMUDGE: "1",
    GIT_AUTHOR_NAME: "trantor carry", GIT_AUTHOR_EMAIL: "carry@example.invalid",
    GIT_COMMITTER_NAME: "trantor carry", GIT_COMMITTER_EMAIL: "carry@example.invalid",
    GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=10",
  });
  // With no user or system config, insteadOf, pushurl and push.default cannot redirect a push.
  if (isolated) Object.assign(out, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  return Object.assign(out, extra);
}

export function remaining(ctx) {
  const left = ctx.deadline - Date.now();
  if (left <= 0) throw new CarryStop("skip", "ran out of time; the next run starts over");
  return left;
}

export function runBounded(ctx, command, args, { env = ctx.env, input, stdio, cwd } = {}) {
  const result = spawnSync(command, args, { cwd, env, input, stdio, timeout: remaining(ctx), maxBuffer: 1024 * 1024 * 1024 });
  if (result.error?.code === "ETIMEDOUT") throw new CarryStop("skip", "ran out of time; the next run starts over");
  if (result.error) throw new CarryStop("error", `could not run ${command}: ${result.error.message}`);
  return result;
}

/** Runs git in `dir`. Returns a Buffer, or null when it failed and `soft` was asked for. */
export function git(ctx, dir, args, { input, env = {}, isolated = false, soft = false, stdio } = {}) {
  const flags = QUIET.flatMap(value => ["-c", value]);
  const result = runBounded(ctx, "git", ["-C", dir, ...flags, ...args], { env: gitEnv(ctx.env, env, isolated), input, stdio });
  if (result.status === 0) return result.stdout ?? Buffer.alloc(0);
  if (soft) return null;
  const lines = redact(String(result.stderr || "")).trim().split("\n").filter(line => !line.startsWith("hint:"));
  throw new CarryStop("error", `git ${args.find(arg => /^[a-z]/.test(arg) && !arg.includes("="))} failed: ${lines.slice(-3).join(" ") || `exit ${result.status}`}`);
}

export const gitText = (ctx, dir, args, options) => {
  const out = git(ctx, dir, args, options);
  return out === null ? null : out.toString("utf8").trim();
};
// Paths travel as latin1 strings: one character per byte, so any file name survives unchanged.
export const gitList = (ctx, dir, args, options) => {
  const out = git(ctx, dir, args, options);
  return out === null ? null : out.toString("latin1").split("\0").filter(Boolean);
};
export const bytes = path => Buffer.from(path, "latin1");
export const shown = path => bytes(path).toString("utf8");
export const onDisk = (root, path) => Buffer.concat([Buffer.from(`${root}/`), bytes(path)]);

export const isAncestor = (ctx, dir, old, next, options = {}) =>
  old === next || git(ctx, dir, ["merge-base", "--is-ancestor", old, next], { ...options, soft: true }) !== null;

/** Raw diff output, plain and merge form: [{ commit, mode, oid, status, path }]. */
export function parseRaw(tokens) {
  const rows = [];
  let commit = "";
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token.startsWith(":")) { commit = token.trim(); continue; }
    const parents = /^:+/.exec(token)[0].length;
    const fields = token.slice(parents).split(" ");
    rows.push({ commit, mode: fields[parents], oid: fields[2 * parents + 1], status: fields.at(-1), path: tokens[++i] });
  }
  return rows;
}

/** Writes one loose blob from bytes already checked, so what was scanned is what is stored. */
export function writeBlob(side, data) {
  const store = Buffer.concat([Buffer.from(`blob ${data.length}\0`), data]);
  const oid = createHash(side.format).update(store).digest("hex");
  const folder = join(side.dir, "objects", oid.slice(0, 2));
  const path = join(folder, oid.slice(2));
  if (!existsSync(path)) {
    mkdirSync(folder, { recursive: true });
    const temp = join(folder, `tmp_obj_${randomUUID()}`);
    writeFileSync(temp, deflateSync(store, { level: 1 }), { mode: 0o444, flush: true });
    renameSync(temp, path);
    syncFolder(folder);
  }
  return oid;
}

const BATCH_BYTES = 64 * 1024 * 1024;

/** Calls onBlob(oid, data) for each object up to maxBytes, and onLarge(oid, size) for the rest. */
export function readBlobs(ctx, dir, oids, { maxBytes = Infinity, onBlob, onLarge, env, isolated }) {
  const unique = [...new Set(oids)];
  if (!unique.length) return;
  const sizes = git(ctx, dir, ["cat-file", "--batch-check"], { input: `${unique.join("\n")}\n`, env, isolated }).toString().trim().split("\n");
  let batch = [], total = 0;
  const flush = () => {
    if (!batch.length) return;
    const out = git(ctx, dir, ["cat-file", "--batch"], { input: `${batch.join("\n")}\n`, env, isolated });
    for (let at = 0; at < out.length;) {
      const end = out.indexOf(10, at);
      const [oid, , size] = out.toString("latin1", at, end).split(" ");
      onBlob(oid, out.subarray(end + 1, end + 1 + Number(size)));
      at = end + 2 + Number(size);
    }
    batch = []; total = 0;
  };
  for (const line of sizes) {
    const [oid, type, size] = line.split(" ");
    if (type !== "blob") throw new CarryStop("error", `git object ${oid.slice(0, 12)} is missing here`);
    if (Number(size) > maxBytes) { onLarge(oid, Number(size)); continue; }
    if (total + Number(size) > BATCH_BYTES) flush();
    batch.push(oid); total += Number(size);
  }
  flush();
}


export function syncFolder(path) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}
