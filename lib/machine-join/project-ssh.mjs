// Project Git settings outlive the CLI installation. Their transport is plain OpenSSH.
import { readFileSync, writeFileSync, readdirSync, lstatSync, renameSync, rmSync, existsSync } from "node:fs";
import { join, resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { shellQuote } from "../../bin/crew/core.mjs";
import { tailnetAddress } from "./validate.mjs";

function readState(root) {
  try { return JSON.parse(readFileSync(join(root, "projects.json"), "utf8")); }
  catch (error) { if (error.code === "ENOENT") return { projects: [] }; throw error; }
}
function writePrivate(path, text) {
  const temporary = `${path}.${randomUUID()}`;
  try {
    writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
}
function saveState(root, state) { writePrivate(join(root, "projects.json"), JSON.stringify(state, null, 2) + "\n"); }
function quotePath(path) {
  if (!isAbsolute(path) || /[\x00-\x1f\x7f"\\%?*\[\]]/.test(path)) throw new Error("The shared SSH file path contains unsupported characters.");
  return `"${path}"`;
}
export function refreshProjectSsh(root, home) {
  const state = readState(root), hosts = [], includes = [];
  state.home = home || state.home || homedir();
  for (const id of readdirSync(root).sort().filter(id => /^[a-f0-9-]{36}$/.test(id))) {
    const directory = join(root, id);
    const dirStat = lstatSync(directory);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error("Unsafe managed SSH directory.");
    const file = join(directory, "config");
    let stat;
    try { stat = lstatSync(file); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw new Error("Unsafe managed SSH config permissions.");
    const host = /^Host ([^\s]+)\n/.exec(readFileSync(file, "utf8"))?.[1];
    if (!tailnetAddress(host)) throw new Error("Invalid managed SSH host.");
    hosts.push(host);
    // Include is conditional: the fallback in a different machine's file must not run first.
    includes.push(`Host ${host}`, ` Include ${quotePath(file)}`);
  }
  const fallback = `Host *${[...new Set(hosts)].map(host => ` !${host}`).join("")}`;
  const file = join(root, "config");
  writePrivate(file, [...includes, fallback, ` Include ${quotePath(join(state.home, ".ssh/config"))}`, " Include /etc/ssh/ssh_config", ""].join("\n"));
  saveState(root, state);
  return { command: `ssh -F ${shellQuote(file)}`, count: hosts.length };
}

// Save ownership before changing Git, so an interrupted setup can still be cleaned up.
export function rememberProjectSsh(root, checkout, { ssh, remote }) {
  const state = readState(root), path = resolve(checkout);
  let project = state.projects.find(row => row.checkout === path);
  if (!project) { project = { checkout: path, remotes: [] }; state.projects.push(project); }
  if (ssh) project.ssh = ssh;
  if (remote && !project.remotes.some(row => row.id === remote.id && row.name === remote.name && row.url === remote.url)) project.remotes.push(remote);
  saveState(root, state);
}

export function forgetProjectSsh(root, id, remaining) {
  const state = readState(root);
  for (const project of state.projects) {
    if (!existsSync(project.checkout)) continue;
    const git = args => {
      const result = spawnSync("git", ["-C", project.checkout, ...args], { encoding: "utf8", timeout: 5000 });
      if (result.status === 0) return result.stdout.trim();
      if (result.status === 1 && args.includes("--get-all")) return "";
      throw new Error("Could not clean up the managed Git settings. Check the project and repeat machine remove.");
    };
    for (const remote of project.remotes.filter(row => row.id === id || !remaining)) {
      const url = git(["config", "--local", "--get-all", `remote.${remote.name}.url`]);
      const push = git(["config", "--local", "--get-all", `remote.${remote.name}.pushurl`]);
      if (url === remote.url && !push) git(["remote", "remove", remote.name]);
    }
    project.remotes = project.remotes.filter(row => remaining && row.id !== id);
    if (!remaining && project.ssh) {
      if (git(["config", "--local", "--get-all", "core.sshCommand"]) === project.ssh) git(["config", "--local", "--unset-all", "core.sshCommand"]);
      delete project.ssh;
    }
  }
  state.projects = state.projects.filter(row => row.ssh || row.remotes.length);
  saveState(root, state);
}
