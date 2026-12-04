import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync,
  realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { canonicalHash } from "../snapshot.mjs";
import { HarnessError } from "./contract.mjs";
import { canonicalManifest } from "./publication.mjs";

export const LINUX_BOUNDARY_VERSION = "linux-bwrap-cgroup-v1";
const text = z.string().min(1).max(8192);
const claim = z.strictObject({ kind: z.enum(["file", "tree"]), key: text,
  mode: z.enum(["read", "write"]) });
export const LinuxBoundaryManifestSchema = z.strictObject({
  root: text,
  claims: z.array(claim).max(100_000),
  scratchRoot: text,
  cgroupRoot: text.default("/sys/fs/cgroup/trantor-dispatcher"),
});

function unavailable(message) {
  return new HarnessError("dispatch_unavailable", `Linux boundary unavailable: ${message}`, 503);
}

function processIdentity(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    if (fields[0] === "Z") return null;
    return { pid, startId: fields[19], bootId: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() };
  } catch { return null; }
}

function sameProcess(identity) {
  if (!identity) return false;
  const current = processIdentity(identity.pid);
  return current?.startId === identity.startId && current?.bootId === identity.bootId;
}

function assertNoHardLinks(root, claims) {
  for (const claim of claims.filter(item => item.mode === "write")) {
    const target = resolve(root, claim.key);
    if (!existsSync(target)) continue;
    const stat = lstatSync(target);
    if (claim.kind === "file" && (stat.nlink !== 1 || !stat.isFile())) {
      throw new HarnessError("claims_invalid", "writable file must be a single-link regular file", 422);
    }
    if (claim.kind === "tree") {
      if (!stat.isDirectory()) throw new HarnessError("claims_invalid", "tree claim is not a directory", 422);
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
  }
}

function runtimeBinds() {
  return ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/etc/ld.so.cache"]
    .filter(path => existsSync(path));
}

function bwrapArguments(root, claims, scratch) {
  const args = ["--die-with-parent", "--new-session", "--unshare-all", "--cap-drop", "ALL",
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--dir", "/scratch",
    "--bind", scratch, "/scratch"];
  for (const path of runtimeBinds()) args.push("--ro-bind", path, path);
  args.push("--ro-bind", root, "/repo");
  for (const item of claims.filter(claim => claim.mode === "write")) {
    const source = resolve(root, item.key);
    if (!existsSync(source)) {
      throw new HarnessError("claims_invalid", `writable ${item.kind} must exist before launch; claim its parent tree for new files`, 422);
    }
    args.push("--bind", source, `/repo/${item.key}`);
  }
  args.push("--setenv", "HOME", "/scratch/home", "--setenv", "TMPDIR", "/scratch/tmp",
    "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin", "--chdir", "/repo");
  return args;
}

function enableController(parent, name) {
  mkdirSync(parent, { recursive: true });
  const controllers = readFileSync(join(parent, "cgroup.controllers"), "utf8").trim().split(/\s+/);
  if (!controllers.includes(name)) throw unavailable(`cgroup v2 ${name} controller is not delegated`);
  writeFileSync(join(parent, "cgroup.subtree_control"), `+${name}`);
}

const controllerSource = `
const { spawn } = require("node:child_process");
let input = "";
process.stdin.on("data", chunk => {
  input += chunk;
  const end = input.indexOf("\\n");
  if (end < 0) return;
  const command = JSON.parse(input.slice(0, end));
  const child = spawn(command.executable, command.args, {
    cwd: process.cwd(), env: command.env, stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  child.on("error", error => {
    process.stdout.write(JSON.stringify({ type: "error", message: error.message }) + "\\n");
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    process.stdout.write(JSON.stringify({ type: "exit", code, signal, stdout, stderr }) + "\\n");
    process.exit(code === null ? 1 : code);
  });
  process.stdout.write(JSON.stringify({ type: "started", pid: child.pid }) + "\\n");
});
`;

async function stopContainment(cgroup, handles) {
  const procs = join(cgroup, "cgroup.procs");
  const kill = join(cgroup, "cgroup.kill");
  try {
    if (existsSync(kill)) writeFileSync(kill, "1");
    else for (const pid of readFileSync(procs, "utf8").trim().split(/\s+/).filter(Boolean).map(Number)) {
      try { process.kill(pid, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let empty = false;
  for (let attempt = 0; attempt < 200; attempt++) {
    if (!existsSync(procs) || !readFileSync(procs, "utf8").trim()) { empty = true; break; }
    await delay(10);
  }
  const escaped = [...handles.values()].filter(handle => sameProcess(handle.identity));
  return { stopped: empty && escaped.length === 0, containmentEmpty: empty,
    escapedPids: escaped.map(handle => handle.identity.pid) };
}

export async function prepareBoundary(manifestInput, attemptId, generation) {
  if (process.platform !== "linux") throw unavailable("host is not Linux");
  const manifest = LinuxBoundaryManifestSchema.parse(manifestInput);
  const version = spawnSync("bwrap", ["--version"], { encoding: "utf8" });
  if (version.error || version.status !== 0) throw unavailable("bubblewrap is missing");
  if (!existsSync("/sys/fs/cgroup/cgroup.controllers")) throw unavailable("cgroup v2 is missing");
  const root = realpathSync(manifest.root);
  const claims = canonicalManifest(root, manifest.claims);
  assertNoHardLinks(root, claims);
  const containmentId = `attempt-${attemptId}-${generation}`.replace(/[^A-Za-z0-9_.-]/g, "-");
  const scratch = join(manifest.scratchRoot, containmentId);
  const parent = manifest.cgroupRoot;
  const cgroup = join(parent, containmentId);
  mkdirSync(join(scratch, "home"), { recursive: true });
  mkdirSync(join(scratch, "tmp"), { recursive: true });
  mkdirSync(join(scratch, "build"), { recursive: true });
  try {
    enableController(parent, "pids");
    mkdirSync(cgroup);
    writeFileSync(join(cgroup, "pids.max"), "128");
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(cgroup, { recursive: true, force: true });
    if (error instanceof HarnessError) throw error;
    throw unavailable(error.message);
  }
  const handles = new Map();
  const stop = async () => {
    const proof = await stopContainment(cgroup, handles);
    return { ...proof, backend: LINUX_BOUNDARY_VERSION, containmentId,
      processes: [...handles.values()].map(handle => handle.identity) };
  };
  const start = (executable, args = [], { env = {} } = {}) => new Promise((resolveStart, rejectStart) => {
    const child = spawn(process.execPath, ["-e", controllerSource], {
      stdio: ["pipe", "pipe", "pipe"], env: { PATH: process.env.PATH || "/usr/bin:/bin" },
    });
    let buffer = "", stderr = "";
    const handle = { controller: child, identity: processIdentity(child.pid), result: null };
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.stdout.on("data", chunk => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        const event = JSON.parse(line);
        if (event.type === "started") {
          handle.sandboxPid = event.pid;
          handle.result = new Promise(resolveResult => { handle.finish = resolveResult; });
          resolveStart({ pid: child.pid, sandboxPid: event.pid, containmentId,
            identity: handle.identity, completion: handle.result });
        } else if (event.type === "exit") {
          handle.finish?.({ ...event, stderr: `${stderr}${event.stderr}` });
        } else if (event.type === "error") {
          rejectStart(unavailable(event.message));
        }
      }
    });
    child.on("error", rejectStart);
    child.on("close", () => handle.finish?.({ code: 1, signal: null, stdout: "", stderr }));
    try {
      writeFileSync(join(cgroup, "cgroup.procs"), String(child.pid));
      handles.set(child.pid, handle);
      child.stdin.write(`${JSON.stringify({ executable: "bwrap",
        args: [...bwrapArguments(root, claims, scratch), "--", executable, ...args],
        env: { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/scratch/home",
          TMPDIR: "/scratch/tmp", ...env } })}\n`);
    } catch (error) {
      try { child.kill("SIGKILL"); } catch {}
      rejectStart(unavailable(`could not contain process: ${error.message}`));
    }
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
      if (!proof.containmentEmpty) throw new HarnessError("attempt_conflict", "refusing cleanup with live contained processes");
      rmSync(cgroup, { recursive: true, force: true });
      rmSync(scratch, { recursive: true, force: true });
      return proof;
    },
  };
  try {
    const probe = await api.run("/usr/bin/true");
    if (probe.code !== 0) throw unavailable(`bubblewrap probe failed: ${JSON.stringify(probe)}`);
  } catch (error) {
    await stop();
    rmSync(cgroup, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
  const allowedPaths = claims.map(item => `${item.mode}:${item.kind}:${item.key}`);
  const capabilityTestDigest = canonicalHash({ backend: LINUX_BOUNDARY_VERSION,
    allowedPaths, namespaceProbe: "pass", cgroupProbe: "pass" });
  return {
    backend: "linux", version: LINUX_BOUNDARY_VERSION,
    allowedPaths, containmentId, capabilityTestDigest, cgroup,
    scratch, sandboxRoot: "/repo", ...api,
  };
}
