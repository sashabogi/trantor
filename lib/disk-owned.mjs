import { basename, dirname, join, resolve, sep } from "node:path";
import { z } from "zod";

const project = z.string().regex(/^[\w-][\w.-]*$/);
const settings = z.object({
  diskProjects: z.record(project, z.object({
    buildFolders: z.array(z.object({
      path: z.string().startsWith("/"), keepNewest: z.number().int().positive(),
    })).default([]),
    simulatorIds: z.array(z.string().uuid()).default([]),
  })).default({}),
  diskCleanSimulators: z.boolean().default(true),
  diskSimulatorIdleDays: z.number().int().positive().max(90).default(3),
  projectsRoot: z.string().startsWith("/").optional(),
  projectFolders: z.record(project, z.string()).default({}),
});

export function diskSettings({ fs, home }) {
  try {
    return settings.parse(JSON.parse(fs.readFileSync(join(home, ".agent-bus", "config.json"), "utf8")));
  } catch { return settings.parse({}); }
}

export function children(fs, path) {
  try {
    if (fs.realpathSync(path) !== resolve(path)) return [];
    return fs.readdirSync(path, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(path, e.name));
  } catch { return []; }
}

function declared(d, config) {
  const roots = [];
  for (const [owner, policy] of Object.entries(config.diskProjects)) {
    for (const { path, keepNewest } of policy.buildFolders) {
      const root = resolve(path);
      if (path !== root || !root.startsWith(d.home + sep) || root.startsWith(join(d.home, ".agent-bus") + sep)) continue;
      roots.push({ root, owner, keepNewest });
    }
  }
  return roots.filter(a => roots.every(b => a === b || !(a.root + sep).startsWith(b.root + sep) && !(b.root + sep).startsWith(a.root + sep)));
}

export function excessBuilds(fs, { root, keepNewest }) {
  return children(fs, root).map(path => ({ path, time: fs.statSync(path).mtimeMs }))
    .sort((a, b) => b.time - a.time || a.path.localeCompare(b.path)).slice(keepNewest);
}

function cargoTarget({ home }, path) {
  return dirname(path) === join(home, ".cache") && /^trantor-[\w.-]+-target$/.test(basename(path));
}

function scratchWorktrees(d, config) {
  const checkout = config.projectFolders.trantor || join(config.projectsRoot || join(d.home, "development"), "trantor");
  if (!d.fs.existsSync(join(checkout, ".git"))) return [];
  const list = d.exec("git", ["-C", checkout, "worktree", "list", "--porcelain", "-z"]);
  if (list.status !== 0) return [];
  const temp = d.fs.realpathSync(d.tempRoot || "/tmp");
  const sessions = join(temp, "claude-" + process.getuid(), "s");
  const commands = d.exec("ps", ["-axo", "pid=,command="]);
  if (commands.status !== 0) return [];
  const live = new Set();
  const registry = join(d.home, ".claude", "sessions");
  if (d.fs.existsSync(registry)) {
    for (const name of d.fs.readdirSync(registry)) {
      if (!name.endsWith(".json")) continue;
      try {
        const row = JSON.parse(d.fs.readFileSync(join(registry, name), "utf8"));
        if (!Number.isSafeInteger(row.pid) || !row.sessionId) return [];
        if (String(commands.stdout).split("\n").some(line => Number(line.trim().split(/\s/, 1)[0]) === row.pid)) live.add(row.sessionId);
      } catch { return []; }
    }
  }
  return String(list.stdout).split("\0\0").slice(1).flatMap(row => {
    const [first, ...fields] = row.split("\0");
    const path = first.slice("worktree ".length);
    if (!first.startsWith("worktree ") || !path.startsWith(sessions + sep)) return [];
    const match = /^([\w-]+)\/scratchpad\/([\w-][\w.-]*)(?:\/trantor)?$/.exec(path.slice(sessions.length + 1));
    if (!match || live.has(match[1]) || String(commands.stdout).includes(match[1])) return [];
    if (d.cwds().some(p => p.startsWith(join(sessions, match[1]) + sep))) return [];
    if (fields.includes("detached")) {
      const head = fields.find(f => f.startsWith("HEAD "))?.slice(5);
      if (!head || !/^[a-f0-9]{40,64}$/.test(head)) return [];
      const refs = d.exec("git", ["-C", checkout, "branch", "--contains", head, "--format=%(refname)"]);
      if (refs.status !== 0 || !String(refs.stdout).includes("refs/heads/")) return [];
    }
    if (fields.some(f => /^(locked|prunable)/.test(f))) return [];
    return [{ type: "scratch-worktree", owner: "trantor", path, checkout }];
  });
}

export function scanOwned(d, measure) {
  const config = diskSettings(d);
  const folders = [], plan = [], kept = [];
  for (const spec of declared(d, config)) {
    const { root, owner } = spec;
    try {
      if (d.fs.realpathSync(root) !== root) throw new Error("linked build root");
      const size = measure(root);
      if (size.partial) throw new Error("incomplete build root scan");
      folders.push({ path: root, owner, bytes: size.bytes });
      for (const { path } of excessBuilds(d.fs, spec)) plan.push({ type: "declared-build", owner, path, root });
    } catch (error) { kept.push({ path: root, reason: "KEPT: " + error.message }); }
  }
  for (const path of children(d.fs, join(d.home, ".cache"))) {
    if (cargoTarget(d, path)) plan.push({ type: "cargo-target", path, owner: "trantor" });
  }
  try { plan.push(...scratchWorktrees(d, config)); }
  catch (error) { kept.push({ reason: "KEPT: scratch session check failed " + error.message }); }
  return { folders, plan, kept };
}

export function verifyOwned(d, item) {
  const config = diskSettings(d);
  if (item.type === "declared-build") {
    const spec = declared(d, config).find(s => s.root === dirname(item.path) && s.owner === item.owner);
    if (spec && excessBuilds(d.fs, spec).some(e => e.path === item.path)) return;
  }
  if (item.type === "cargo-target" && cargoTarget(d, item.path)) return;
  if (item.type === "scratch-worktree" && scratchWorktrees(d, config).some(w => w.path === item.path && w.checkout === item.checkout)) return;
  throw new Error("ownership or retention changed");
}

export function checkGit(d, root, path) {
  const status = d.exec("git", ["-C", root, "status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]);
  if (status.status !== 0) throw new Error("could not determine git status");
  if (String(status.stdout).trim()) throw new Error("uncommitted changes");
  if (root === path) return;
  const tracked = d.exec("git", ["-C", root, "--literal-pathspecs", "ls-files", "--", path.slice(root.length + 1)]);
  if (tracked.status !== 0 || String(tracked.stdout).trim()) throw new Error("git-tracked or unreadable output");
}

export function protectParentRepo(d, path) {
  for (let parent = dirname(path); parent !== d.home && parent !== dirname(parent); parent = dirname(parent)) {
    try { d.fs.lstatSync(join(parent, ".git")); }
    catch (error) { if (error.code === "ENOENT") continue; throw error; }
    checkGit(d, parent, path);
    break;
  }
}
