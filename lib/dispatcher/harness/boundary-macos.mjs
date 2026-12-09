import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readSync, realpathSync, rmSync } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalHash } from "../snapshot.mjs";
import { HarnessError } from "./contract.mjs";
import { canonicalManifest } from "./publication.mjs";

export const MACOS_BOUNDARY_VERSION = "macos-seatbelt-pgroup-v1";
const text = z.string().min(1).max(8192);
const claim = z.strictObject({ kind: z.enum(["file", "tree"]), key: text,
  mode: z.enum(["read", "write"]) });
export const MacBoundaryManifestSchema = z.strictObject({
  root: text,
  claims: z.array(claim).max(100_000),
  scratchRoot: text,
  executionIdentity: text,
  proxyService: text.optional(),
  testOnly: z.boolean().default(false),
});

function unavailable(message) {
  return new HarnessError("dispatch_unavailable", `macOS boundary unavailable: ${message}`, 503);
}

const literal = path => `(literal ${JSON.stringify(path)})`;
const subpath = path => `(subpath ${JSON.stringify(path)})`;

function ancestors(paths) {
  const out = new Set();
  for (const path of paths) for (let dir = dirname(path); ; dir = dirname(dir)) { out.add(dir); if (dir === dirname(dir)) break; }
  return [...out].sort();
}

export function seatbeltProfile(root, claims, scratch, proxyService, executionPrefixes = []) {
  const profile = ["(version 1)", "(deny default)", "(allow signal (target same-sandbox))",
    "(allow process-fork)", "(allow sysctl-read)",
    `(allow file-read* file-read-metadata ${subpath(root)} ${subpath(scratch)})`];
  // node realpaths its own paths at startup: stat (metadata only) every ancestor of what it may read.
  for (const dir of ancestors([root, scratch, ...executionPrefixes])) profile.push(`(allow file-read-metadata ${literal(dir)})`, `(allow file-read* ${literal(join(dir, "package.json"))})`);
  for (const path of ["/usr", "/bin", "/sbin", "/lib", "/System", "/Library/Apple",
    "/usr/local", "/opt/homebrew", "/opt/local", "/private/etc/ssl"]) {
    profile.push(`(allow file-read* file-read-metadata file-map-executable ${subpath(path)})`);
  }
  for (const path of executionPrefixes) {
    profile.push(`(allow file-read* file-read-metadata file-map-executable ${subpath(path)})`);
    profile.push(`(allow process-exec ${subpath(path)})`);
  }
  profile.push('(allow file-read* (subpath "/private/var/db/dyld") (subpath "/System/Volumes/Preboot/Cryptexes") (literal "/"))');
  for (const path of ["/dev/null", "/dev/random", "/dev/urandom"]) {
    profile.push(`(allow file-read* file-write* file-read-metadata ${literal(path)})`);
  }
  profile.push(`(allow process-exec ${subpath("/usr")} ${subpath("/bin")} ${subpath("/sbin")}`,
    `${subpath("/usr/local")} ${subpath("/opt/homebrew")} ${subpath("/opt/local")})`);
  for (const claim of claims.filter(item => item.mode === "write")) {
    const path = resolve(root, claim.key);
    profile.push(`(allow file-write* ${claim.kind === "tree" ? subpath(path) : literal(path)})`);
  }
  profile.push(`(allow file-write* ${subpath(scratch)})`);
  profile.push("(deny network*)", "(deny appleevent-send)", "(deny job-creation)",
    "(deny system-socket)");
  if (proxyService) profile.push(`(allow mach-lookup (global-name ${JSON.stringify(proxyService)}))`);
  return profile.join("\n");
}

function shebang(executable) {
  const buffer = Buffer.alloc(4096);
  const fd = openSync(executable, "r");
  try {
    const bytes = readSync(fd, buffer, 0, buffer.length, 0);
    if (buffer.toString("utf8", 0, 2) !== "#!") return "";
    return buffer.toString("utf8", 0, bytes).split(/\r?\n/, 1)[0].slice(2).trim();
  } finally {
    closeSync(fd);
  }
}

function pathBinary(command, pathValue) {
  if (command.includes("/")) {
    try { return realpathSync(command); } catch { return null; }
  }
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    try { return realpathSync(join(directory, command)); } catch {}
  }
  return null;
}

function nodeInterpreter(line, pathValue) {
  const words = line.split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  if (["node", "nodejs"].includes(basename(words[0]))) return pathBinary(words[0], pathValue);
  if (basename(words[0]) !== "env") return null;
  const command = words.slice(1).find(word => ["node", "nodejs"].includes(basename(word)));
  return command ? pathBinary(command, pathValue) : null;
}

function commandInstallPrefixes(executable, pathValue) {
  const prefixes = new Set();
  const add = binary => {
    if (!binary) return;
    const directory = dirname(realpathSync(binary));
    if (basename(directory) !== "bin") return;
    const prefix = dirname(directory);
    if (prefix !== "/") prefixes.add(prefix);
  };
  const resolved = realpathSync(executable);
  add(resolved);
  add(nodeInterpreter(shebang(resolved), pathValue));
  return [...prefixes];
}

function processRows() {
  const result = spawnSync("ps", ["-axo", "pid=,ppid=,pgid=,stat=,lstart="], { encoding: "utf8" });
  if (result.status !== 0) throw unavailable("cannot record process identities");
  return result.stdout.split("\n").map(line => line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/))
    .filter(match => match && !match[4].startsWith("Z"))
    .map(match => ({ pid: Number(match[1]), parent: Number(match[2]),
      group: Number(match[3]), start: match[5] }));
}

function descendants(rows, pid) {
  const ids = new Set([pid]);
  let before;
  do {
    before = ids.size;
    for (const row of rows) if (ids.has(row.parent)) ids.add(row.pid);
  } while (ids.size > before);
  return rows.filter(row => ids.has(row.pid));
}

export function createStop(handles, containmentId, rows = processRows) {
  return async () => {
    let escaped = false;
    for (const handle of handles) {
      const before = descendants(rows(), handle.pid);
      for (const row of before) {
        try { process.kill(row.pid, "SIGKILL"); } catch (error) {
          if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
        }
      }
      try { process.kill(-handle.pid, "SIGKILL"); } catch (error) {
        if (error.code !== "ESRCH" && error.code !== "EPERM") throw error;
      }
    }
    for (let attempt = 0; attempt < 200 && handles.size; attempt++) {
      const current = rows();
      escaped = [...handles].some(handle => descendants(current, handle.pid).length > 0);
      if (!escaped) break;
      await delay(10);
    }
    return { stopped: !escaped, containmentEmpty: !escaped,
      backend: MACOS_BOUNDARY_VERSION, containmentId,
      processes: [...handles].map(handle => handle.identity) };
  };
}

export async function prepareBoundary(manifestInput, attemptId, generation) {
  if (process.platform !== "darwin") throw unavailable("host is not macOS");
  const manifest = MacBoundaryManifestSchema.parse(manifestInput);
  const identity = spawnSync("id", ["-u", manifest.executionIdentity], { encoding: "utf8" });
  if (identity.error || identity.status !== 0) throw unavailable("dedicated execution identity is missing");
  if (Number(identity.stdout.trim()) === 0
    || (!manifest.testOnly && Number(identity.stdout.trim()) === process.getuid())) {
    throw unavailable("execution identity must be dedicated and unprivileged");
  }
  const sandbox = spawnSync("sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"],
    { encoding: "utf8" });
  if (sandbox.error || sandbox.status !== 0) throw unavailable("sandbox-exec qualification failed");
  const root = realpathSync(manifest.root);
  const claims = canonicalManifest(root, manifest.claims);
  for (const item of claims.filter(item => item.mode === "write")) {
    if (!existsSync(resolve(root, item.key))) {
      throw new HarnessError("claims_invalid", "writable targets must exist; new files require an existing parent tree claim", 422);
    }
  }
  const containmentId = `attempt-${attemptId}-${generation}`.replace(/[^A-Za-z0-9_.-]/g, "-");
  const scratch = join(manifest.scratchRoot, containmentId);
  mkdirSync(join(scratch, "home"), { recursive: true });
  mkdirSync(join(scratch, "tmp"), { recursive: true });
  mkdirSync(join(scratch, "build"), { recursive: true });
  const profile = seatbeltProfile(root, claims, scratch, manifest.proxyService);
  const handles = new Set();
  const stop = createStop(handles, containmentId);
  const start = (executable, args = [], { env = {} } = {}) => new Promise((resolveStart, rejectStart) => {
    const childEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: join(scratch, "home"),
      TMPDIR: join(scratch, "tmp"), ...env };
    const profile = seatbeltProfile(root, claims, scratch, manifest.proxyService,
      commandInstallPrefixes(executable, childEnv.PATH));
    const supervisor = manifest.testOnly ? "sandbox-exec" : "/usr/bin/sudo";
    const supervisorArgs = manifest.testOnly ? ["-p", profile, executable, ...args]
      : ["-n", "-u", manifest.executionIdentity, "--", "/usr/bin/sandbox-exec",
        "-p", profile, executable, ...args];
    const child = spawn(supervisor, supervisorArgs, {
      cwd: root, detached: true, env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const identity = processRows().find(row => row.pid === child.pid) || null;
    const handle = { pid: child.pid, identity };
    handles.add(handle);
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const completion = new Promise(resolveResult => child.on("exit", (code, signal) => {
      handles.delete(handle);
      resolveResult({ code, signal, stdout, stderr });
    }));
    child.on("error", error => { handles.delete(handle); rejectStart(error); });
    resolveStart({ pid: child.pid, containmentId, identity, completion });
  });
  const api = {
    start,
    async run(executable, args = [], options = {}) {
      const handle = await start(executable, args, options);
      return handle.completion;
    },
    stop,
    async cleanup() {
      const proof = await stop();
      if (!proof.containmentEmpty) throw new HarnessError("attempt_conflict", "orphan process survived sandbox stop");
      rmSync(scratch, { recursive: true, force: true });
      return proof;
    },
  };
  const probe = await api.run("/usr/bin/true");
  if (probe.code !== 0) {
    await stop();
    rmSync(scratch, { recursive: true, force: true });
    throw unavailable(`Seatbelt probe exited ${probe.code}: ${probe.stderr}`);
  }
  const allowedPaths = claims.map(item => `${item.mode}:${item.kind}:${item.key}`);
  return { backend: "macos", version: MACOS_BOUNDARY_VERSION, allowedPaths,
    containmentId, capabilityTestDigest: canonicalHash({ backend: MACOS_BOUNDARY_VERSION,
      allowedPaths, seatbeltProbe: "pass", processGroupProbe: "pass" }),
    scratch, sandboxRoot: root, profile, ...api };
}
