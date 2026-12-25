// #18253: what of a checkout travels to the other machine, and where results may come back to.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isEnvFile } from "../env-files.mjs";
import { hostId } from "../project.mjs";

function gitPaths(root, args) {
  const result = spawnSync("git", ["-C", root, "ls-files", "-z", ...args], { encoding: "utf8", maxBuffer: 512 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`git could not list the project's files: ${result.error?.message || result.stderr.trim()}`);
  return result.stdout.split("\0").filter(Boolean);
}

/** The present files of a checkout, uncommitted and untracked ones included. Links go separately, because
 *  the rsync of macOS stops at a link whose target is missing. */
export function projectFiles(root) {
  const files = [], links = [];
  let newest = 0;
  const own = new Set(gitPaths(root, ["--cached"]));
  for (const path of new Set([...own, ...gitPaths(root, ["--others", "--exclude-standard"])])) {
    if (isEnvFile(path)) continue;
    let kind;
    try { kind = lstatSync(join(root, path)); } catch { continue; }
    if (kind.isSymbolicLink()) links.push([path, readlinkSync(join(root, path))]);
    else if (kind.isFile()) { files.push(path); newest = Math.max(newest, kind.mtimeMs); }
    else if (kind.isDirectory() && own.has(path) && existsSync(join(root, path, ".git"))) {
      const inner = projectFiles(join(root, path));
      files.push(...inner.files.map(file => `${path}/${file}`));
      links.push(...inner.links.map(([file, target]) => [`${path}/${file}`, target]));
      newest = Math.max(newest, inner.newest);
    }
  }
  return { files, links, newest };
}

const second = ms => Math.floor(ms / 1000);

/** rsync compares size and whole seconds. A file changed in this very second could change again in it and
 *  look the same, so the copy starts once the second is over. */
export async function settle(newest, now = Date.now()) {
  if (second(newest) !== second(now)) return;
  await new Promise(done => setTimeout(done, 1000 - now % 1000 + 5));
}

/** One folder per project and checkout: two checkouts of a project never share one. */
export function checkoutKey(project, root, host = hostId()) {
  const name = project.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 40) || "project";
  return `${name}-${createHash("sha256").update(`${host}\0${root}`).digest("hex").slice(0, 12)}`;
}

/** The path of a result relative to the project's root. root is a real path. */
export function resultPath(root, cwd, path) {
  const at = resolve(cwd, path), inside = relative(root, at);
  const refuse = why => { throw new Error(`--get ${path}: ${why}`); };
  if (!inside) refuse("name a file or folder in the project, not the whole project");
  if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) refuse("this is outside the project");
  if (inside.split(sep).includes(".git") || isEnvFile(inside)) refuse("git data and environment files are never brought back");
  let there = at;
  while (!lstatSync(there, { throwIfNoEntry: false })) there = dirname(there);
  if (realpathSync(there) !== there) refuse("this goes through a link");
  return inside;
}
