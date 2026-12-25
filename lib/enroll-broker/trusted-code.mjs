// Whoever can change the code of the enrolment service gets the owner's key. Finds the first path that lets another account.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";

/// who: { uid, gid } of the account that runs the service, and the gid of the seats' group.
function sharedWithOthers({ mode, uid: owner, gid: group }, { uid, gid, seats }) {
  const ownGroup = owner === 0 ? 0 : gid;
  return ![0, uid].includes(owner) || !!(mode & 0o002) || (!!(mode & 0o020) && (group !== ownGroup || group === seats));
}

// In a sticky folder such as /tmp nobody can swap an entry of another account.
const keepsEntries = (stat, who) => [0, who.uid].includes(stat.uid) && !!(stat.mode & 0o1000);

/// The path itself or a folder above it, or "".
export function changeableBy(path, who) {
  const start = realpathSync(path);
  for (let at = start; ; at = dirname(at)) {
    const stat = statSync(at);
    if (sharedWithOthers(stat, who) && !(at !== start && keepsEntries(stat, who))) return at;
    if (at === dirname(at)) return "";
  }
}

const resolved = path => { try { return realpathSync(path); } catch { return ""; } };

/// Everything in a folder, and what its links point to.
function changeableIn(folder, who, seen) {
  const open = [folder];
  while (open.length) {
    const at = open.pop();
    if (seen.has(at)) continue;
    seen.add(at);
    const stat = statSync(at);
    if (sharedWithOthers(stat, who)) return at;
    if (!stat.isDirectory()) continue;
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      if (!entry.isSymbolicLink()) { open.push(join(at, entry.name)); continue; }
      const target = resolved(join(at, entry.name));
      const above = target && !seen.has(target) && !target.startsWith(folder + sep) && changeableBy(target, who);
      if (above) return above;
      if (target) open.push(target);
    }
  }
  return "";
}

/// Where Node finds the package's dependencies: in its own node_modules or in one further up.
function dependencyFolders(root) {
  let names = [];
  try { names = Object.keys(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies || {}); } catch {}
  return names.flatMap(name => {
    for (let at = root; ; at = dirname(at)) {
      const folder = join(at, "node_modules", name);
      if (existsSync(folder)) return [realpathSync(folder)];
      if (at === dirname(at)) return [];
    }
  });
}

/// Node itself, the whole package and its dependencies.
export function codeChangeableBy({ node, script }, who) {
  const root = dirname(dirname(realpathSync(script))), seen = new Set();
  for (const path of [node, root, ...dependencyFolders(root)]) {
    const found = changeableBy(path, who);
    if (found) return found;
  }
  for (const folder of [root, ...dependencyFolders(root)]) {
    const found = changeableIn(folder, who, seen);
    if (found) return found;
  }
  return "";
}
