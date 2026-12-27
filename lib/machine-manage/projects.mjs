// #18435: machine projects — the known projects of this computer, sized, and (with --for) which of
// them the machine already has, read from the machine's own list in one call.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { asRecord, asString } from "../decode.mjs";
import { checkoutFor, isProjectId, localProjectNames } from "../project.mjs";
import { configPath, readMachinesConfig, resolveMachine } from "../machines.mjs";
import { runCommand } from "../machine-setup/transport.mjs";
import { machineSshArgs } from "../machine-ssh-config.mjs";

export const PROJECT_ROW_LIMIT = 200;
const SIZE_WORKERS = 8;
// git count-objects -v reports KiB; bytes is size plus size-pack.
const countObjectsBytes = raw => {
  const pick = key => Number(new RegExp(`(^|\\n)${key}: (\\d+)\\n`).exec(raw)?.[2] ?? NaN);
  const bytes = (pick("size") + pick("size-pack")) * 1024;
  return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
};
// Also the repositories of the projects folder: with one hub address for all, none of them is in the config.
export function knownProjects(config, env = process.env) {
  const hubs = asRecord(config?.hubs) || {}, folders = asRecord(config?.projectFolders) || {};
  const local = localProjectNames(env).filter(project => existsSync(join(checkoutFor(project, env), ".git")));
  return [...new Set([...Object.keys(hubs), ...Object.keys(folders), ...local])].filter(isProjectId).sort().slice(0, PROJECT_ROW_LIMIT);
}
export async function projectRow(project, folder, git) {
  if (!folder || !existsSync(folder)) return { project, bytes: null, copy: "no-folder" };
  try { await git(["-C", folder, "rev-parse", "--verify", "HEAD"]); }
  catch { return { project, bytes: null, copy: "no-commit" }; }
  let bytes = null;
  try { bytes = countObjectsBytes(await git(["-C", folder, "count-objects", "-v"])); }
  catch { /* The copy is still a copy when its size cannot be measured. */ }
  return { project, bytes, copy: "ok" };
}
// Runs a few git probes at once so 100 projects still answer within seconds.
export async function localProjectRows({ env = process.env, config = readMachinesConfig(configPath(env)), checkout = project => checkoutFor(project, env), git } = {}) {
  const runGit = git ?? (args => runCommand("git", args, { timeout: 30_000, env }));
  const names = knownProjects(config, env);
  const rows = Array.from({ length: names.length });
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const index = next++;
      const project = names[index];
      const folder = asString(asRecord(config.projectFolders)?.[project]) || checkout(project);
      rows[index] = await projectRow(project, folder, runGit);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(SIZE_WORKERS, names.length)) }, worker));
  return rows;
}
// The machine's own list in one SSH call: project -> present. Returns null when the remote CLI
// can't list its projects: unknown is never "not there", and an older one answers with an empty list.
export async function machineProjectPresence(label, { env = process.env, config = readMachinesConfig(configPath(env)), run = runCommand } = {}) {
  const target = resolveMachine(label, config);
  const entry = config.machines?.[target];
  if (!entry || !asString(entry.ssh)) throw new Error("Machine not found.");
  const command = `exec "\${SHELL:-/bin/sh}" -lc 'trantor machine self --json --check-data'`;
  const raw = await run("ssh", [...machineSshArgs(entry.ssh, [], { env }), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", entry.ssh, command], { timeout: 30_000, env });
  let self;
  try { self = JSON.parse(String(raw).trim().split("\n").at(-1)); } catch { throw new Error("The machine did not answer its self report."); }
  const check = asRecord(self?.check);
  const rows = check?.projects;
  const presence = new Map();
  if (Array.isArray(rows) && (rows.length || check.listed === true) && rows.every(row => asRecord(row) && asString(row.project) && [true, false].includes(row.present))) {
    for (const row of rows) presence.set(row.project, row.present);
    return presence;
  }
  return null;
}
