import { machineSshArgs, machineRsyncRoute } from "../machine-ssh-config.mjs";
// #18253: rsync over the known SSH route, and the runner's own files. The runner travels with every run, so
// the other machine's Trantor may be older or newer.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"];
const PACKAGE = fileURLToPath(new URL("../..", import.meta.url));
const RUNNER = "lib/run/runner.mjs", WATCHER = "lib/run/watch.mjs";
const SOME_MISSING = 23, VANISHED = 24;
const RETRIES = 3;
const RELATIVE_IMPORT = /^(?:import\s*|(?:import|export)\b[^;"']*\bfrom\s*)["'](\.{1,2}\/[^"']+)["']/gm;

function rsync(args, paths, signal, route) {
  return new Promise((done, fail) => {
    const child = spawn("rsync", ["-rlptz", "--timeout=60", "--from0", "--files-from=-", "-e", ["ssh", ...machineSshArgs(route, SSH_OPTIONS)].map(arg => /^[a-zA-Z0-9_=./-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '""')}"`).join(" "), ...args],
      { stdio: ["pipe", "ignore", "pipe"], signal });
    let errors = "";
    child.stderr.setEncoding("utf8").on("data", text => { errors = (errors + text).slice(-2000); });
    child.stdin.on("error", () => { /* The exit code tells. */ });
    child.once("error", fail);
    child.once("close", code => done({ code, errors: errors.trim() }));
    child.stdin.end(paths.map(path => `${path}\0`).join(""));
  });
}

/** Copies files to a folder there. One that disappears meanwhile, as temporary files do, is left out. */
export async function pushFiles({ from, files, ssh, to, signal }) {
  let present = files, result;
  for (let attempt = 0; attempt < RETRIES; attempt++) {
    result = await rsync(["--force", `${from}/`, `${machineRsyncRoute(ssh)}:${to}/`], present, signal, ssh);
    if (result.code === 0) return;
    if (result.code !== SOME_MISSING && result.code !== VANISHED) break;
    const left = present.filter(path => existsSync(join(from, path)));
    if (left.length === present.length) break;
    present = left;
  }
  throw new Error(`copying the files failed: ${result.errors || `rsync exited ${result.code}`}`);
}

/** Brings results back to the same place. Links that lead out of the project stay there. */
export async function fetchFiles({ from, files, ssh, to, signal }) {
  const { code, errors } = await rsync(["--safe-links", `${machineRsyncRoute(ssh)}:${from}/`, `${to}/`], files, signal, ssh);
  if (code !== 0) throw new Error(`bringing the results back failed: ${errors || `rsync exited ${code}`}`);
}

/** The runner, its watcher and everything they import by a relative path. */
export function moduleFiles(entries = [RUNNER, WATCHER], root = PACKAGE) {
  const found = new Set(), open = entries.map(entry => resolve(root, entry));
  for (let path = open.pop(); path; path = open.pop()) {
    if (found.has(path)) continue;
    found.add(path);
    for (const [, target] of readFileSync(path, "utf8").matchAll(RELATIVE_IMPORT)) open.push(resolve(dirname(path), target));
  }
  return [...found].map(path => relative(root, path)).sort();
}

/** Puts the runner there under a name made from its content, so runs of different versions never mix. */
export async function shipRunner({ ssh, root, signal }) {
  const files = moduleFiles(), hash = createHash("sha256");
  for (const path of files) hash.update(path).update(readFileSync(join(PACKAGE, path)));
  const to = `${root}/runner-${hash.digest("hex").slice(0, 12)}`;
  await pushFiles({ from: PACKAGE, files, ssh, to, signal });
  return `${to}/${RUNNER}`;
}

export const localRunner = join(PACKAGE, RUNNER);
