import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { canonicalHash } from "../snapshot.mjs";
import { HarnessError } from "./contract.mjs";

function gitRun(worktree, args) {
  const result = spawnSync("git", args, { cwd: worktree, encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  return { ok: result.status === 0, out: String(result.stdout || ""),
    err: String(result.stderr || "").trim() };
}

function checkedGit(worktree, args) {
  const result = gitRun(worktree, args);
  if (!result.ok) throw new HarnessError("attempt_conflict", `publication git check failed: ${result.err}`);
  return result.out;
}

export function canonicalRelativePath(key) {
  if (!key || key.includes("\0") || key.includes("\\") || key.startsWith("/")) {
    throw new HarnessError("claims_invalid", "claim path must be repository-relative", 422);
  }
  const parts = key.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) {
    throw new HarnessError("claims_invalid", "claim path contains traversal", 422);
  }
  if (parts.some(part => part === ".git")) {
    throw new HarnessError("permission_denied", "repository metadata is read-only", 403);
  }
  return parts.join("/");
}

function inside(root, candidate) {
  const rel = relative(root, candidate);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith(sep));
}

function existingParent(path) {
  let current = path;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) throw new HarnessError("claims_invalid", "claim has no existing parent", 422);
    current = parent;
  }
  return current;
}

export function canonicalClaim(root, claim) {
  const key = canonicalRelativePath(claim.key);
  const canonicalRoot = realpathSync(root);
  const target = resolve(canonicalRoot, key);
  const parent = realpathSync(existingParent(target));
  if (!inside(canonicalRoot, parent) || (existsSync(target) && !inside(canonicalRoot, realpathSync(target)))) {
    throw new HarnessError("claims_invalid", "claim resolves outside the checkout", 422);
  }
  if (claim.mode === "write" && existsSync(target) && claim.kind === "file") {
    const stat = statSync(target);
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new HarnessError("claims_invalid", "writable file claims require one non-linked regular file", 422);
    }
  }
  return { kind: claim.kind, mode: claim.mode, key };
}

export function canonicalManifest(root, manifest) {
  const claims = manifest.map(claim => canonicalClaim(root, claim)).sort((a, b) =>
    a.key.localeCompare(b.key) || a.kind.localeCompare(b.kind) || a.mode.localeCompare(b.mode));
  for (const claim of claims.filter(item => item.mode === "write" && item.kind === "tree")) {
    const target = resolve(root, claim.key);
    if (!existsSync(target)) continue;
    if (!lstatSync(target).isDirectory()) {
      throw new HarnessError("claims_invalid", "tree claim is not a directory", 422);
    }
    const pending = [target];
    while (pending.length) {
      const directory = pending.pop();
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) pending.push(path);
        else if (entry.isFile() && statSync(path).nlink !== 1) {
          throw new HarnessError("claims_invalid", "writable tree contains a hard-linked file", 422);
        }
      }
    }
  }
  return claims;
}

function claimed(claims, key, isNew) {
  const file = claims.some(claim => claim.mode === "write"
    && ((claim.kind === "file" && claim.key === key)
      || (claim.kind === "tree" && (key === claim.key || key.startsWith(`${claim.key}/`)))));
  if (!file) return false;
  if (!isNew) return true;
  return claims.some(claim => claim.mode === "write" && claim.kind === "tree"
    && (dirname(key) === claim.key || dirname(key).startsWith(`${claim.key}/`)));
}

function parseDiff(output) {
  const fields = output.split("\0");
  const changes = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const from = fields[index++], to = fields[index++];
      changes.push({ status: "D", path: from }, { status: "A", path: to });
    } else {
      changes.push({ status: status[0], path: fields[index++] });
    }
  }
  return changes;
}

export function inspectPublication(worktree, baseSha, manifest, runner = gitRun) {
  const root = realpathSync(worktree);
  const claims = canonicalManifest(root, manifest);
  const ancestry = runner(root, ["merge-base", "--is-ancestor", baseSha, "HEAD"]);
  if (!ancestry.ok) throw new HarnessError("attempt_conflict", "base SHA is not an ancestor of the attempt HEAD");
  const diff = runner(root, ["diff", "--name-status", "-z", "--find-renames", baseSha, "--"]);
  if (!diff.ok) throw new HarnessError("attempt_conflict", `cannot inspect publication diff: ${diff.err}`);
  const untracked = runner(root, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!untracked.ok) throw new HarnessError("attempt_conflict", `cannot inspect untracked files: ${untracked.err}`);
  const changes = [...parseDiff(diff.out), ...untracked.out.split("\0").filter(Boolean)
    .map(path => ({ status: "A", path }))];
  for (const change of changes) {
    const key = canonicalRelativePath(change.path);
    canonicalClaim(root, { kind: "file", mode: "read", key });
    if (!claimed(claims, key, change.status === "A")) {
      throw new HarnessError("permission_denied", `publication path is outside the write manifest: ${key}`, 403);
    }
  }
  return { root, claims, changes };
}

function recoveryFiles(root, changes) {
  return changes.filter(change => change.status !== "A" || existsSync(join(root, change.path)))
    .filter(change => existsSync(join(root, change.path))).map(change => {
      const path = join(root, change.path);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        throw new HarnessError("permission_denied", "recovery accepts regular non-symlink files", 403);
      }
      return { path: change.path, mode: stat.mode & 0o777,
        content: readFileSync(path).toString("base64") };
    });
}

export function createPublicationBroker({ runner = gitRun } = {}) {
  return {
    inspect({ worktree, baseSha, manifest }) {
      return inspectPublication(worktree, baseSha, manifest, runner);
    },
    assertPublishable({ worktree, baseSha, manifest, generation, expectedGeneration }) {
      if (generation !== expectedGeneration) {
        throw new HarnessError("attempt_conflict", "stale generation cannot publish");
      }
      return inspectPublication(worktree, baseSha, manifest, runner);
    },
    preserve(launch, stopProof) {
      if (stopProof?.stopped !== true || stopProof?.containmentEmpty !== true) {
        throw new HarnessError("attempt_conflict", "recovery requires proved process containment");
      }
      if (!launch.worktree) throw new HarnessError("claims_invalid", "recovery requires a worktree", 422);
      const inspected = inspectPublication(launch.worktree, launch.baseSha, launch.manifest, runner);
      const identity = String(launch.contract.card || launch.attemptId).replace(/[^A-Za-z0-9_-]/g, "-");
      const harvestRef = `refs/heads/harvest/${identity}`;
      const harvestSha = checkedGit(launch.worktree, ["rev-parse", "HEAD"]).trim();
      const updated = runner(launch.worktree, ["update-ref", harvestRef, harvestSha]);
      if (!updated.ok) throw new HarnessError("attempt_conflict", `harvest ref was not preserved: ${updated.err}`);
      const payload = {
        schemaVersion: 1,
        baseSha: launch.baseSha,
        headSha: harvestSha,
        changes: inspected.changes,
        files: recoveryFiles(inspected.root, inspected.changes),
      };
      const contentHash = canonicalHash(payload);
      const output = join(launch.worktree, ".agent-bus-out", "dispatcher-recovery",
        `${launch.attemptId}-${launch.generation}.json`);
      mkdirSync(dirname(output), { recursive: true });
      writeFileSync(output, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
      return { harvestRef, harvestSha, artifact: { path: output, contentHash },
        contentHash, changes: inspected.changes };
    },
  };
}
