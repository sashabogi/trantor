// #17851: a clean copy of one commit to run a check in, and the small environment the check gets.
import { createHash, randomBytes } from "node:crypto";
import { execFile, spawnSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { applyWorktreeDeclaration, readWorktreeDeclaration } from "../seat-worktree.mjs";
import { owner, ownerAlive, stopRecorded, strays } from "./process.mjs";

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock"];
const PREFIX = "tchk-";
export const RECORD = "processes.json";
const OWNER = "owner.json";
const YOUNG_MS = 60_000;
const inUse = new Set();

export function git(args, cwd, timeout = 20_000) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout, maxBuffer: 32 * 1024 * 1024 });
  return { ok: r.status === 0, out: String(r.stdout || "").trimEnd(),
    error: String(r.stderr || r.error?.message || "").trim().split("\n")[0] };
}

/// One short folder per bus folder: sockets made by tests have a length limit, and a test bus must
/// never sweep the checks of the real one.
export function workRoot(busDir, env = process.env) {
  const parent = env.TRANTOR_CHECKS_ROOT || "/tmp";
  const root = join(realpathSync(parent), `trantor-checks-${createHash("sha256").update(busDir).digest("hex").slice(0, 8)}`);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = lstatSync(root);
  if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid())) throw new Error(`${root} belongs to somebody else`);
  return root;
}

function abandoned(dir) {
  if (inUse.has(dir)) return false;
  let who;
  try { who = JSON.parse(readFileSync(join(dir, OWNER), "utf8")); } catch {
    // Being made right now, or killed before its owner was written.
    try { return Date.now() - lstatSync(dir).mtimeMs > YOUNG_MS; } catch { return false; }
  }
  return who.pid === process.pid || !ownerAlive(who);
}

/// Folders of runners that are gone: stop what is on the record, then remove them. The lock should
/// leave no others, but a living owner's folder is never touched, whatever the lock says. Returns
/// processes that may still belong to them.
export async function sweep(root) {
  const left = [];
  for (const name of readdirSync(root).filter(n => n.startsWith(PREFIX) && abandoned(join(root, n)))) {
    await stopRecorded(join(root, name, RECORD));
    left.push(...await strays(name));
    await remove(join(root, name));
  }
  return left;
}

/// Off the main thread: a copy of the packages is tens of thousands of files.
export async function remove(dir) {
  try { await rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch { /* the next sweep tries again */ }
  inUse.delete(dir);
}

/// A shared clone and not a worktree: the check gets its own refs and no remote, so nothing it
/// does with git can move a branch of the project or push.
export async function checkout({ root, source, seatDir, sha }) {
  const marker = PREFIX + randomBytes(5).toString("hex");
  const dir = join(root, marker);
  const repo = join(dir, "repo");
  inUse.add(dir);
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, OWNER), JSON.stringify(owner()), { mode: 0o600 });
  for (const sub of ["home", "tmp", "bus"]) mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 });
  const place = { marker, dir, repo };
  const quiet = ["-c", "core.hooksPath=/dev/null", "-c", "advice.detachedHead=false"];
  const steps = [
    [[...quiet, "clone", "-q", "--template=", "--shared", "--no-checkout", source, repo], dir],
    [["remote", "remove", "origin"], repo],
    [[...quiet, "checkout", "-q", "--detach", sha], repo],
  ];
  for (const [args, cwd] of steps) {
    const r = git(args, cwd, 120_000);
    if (!r.ok) return { ...place, error: `no clean copy of the commit: ${r.error}` };
  }
  writeFileSync(join(dir, "home", ".gitconfig"), "[user]\n\tname = checks\n\temail = checks@localhost\n");
  const decl = readWorktreeDeclaration(source);
  // Stubs are written, but real config files stay out: they hold keys.
  const provision = decl?.provision.filter(p => p.mode === "stub");
  if (decl) applyWorktreeDeclaration({ ...decl, link: [], provision }, { root: source, seatDir: repo });
  const missing = await copyNeighbours({ dir, repo, source, wanted: decl?.link || [] })
    || await copyDependencies({ dir, repo, places: [source, seatDir] });
  return missing ? { ...place, error: missing } : place;
}

const bytes = path => { try { return readFileSync(path); } catch { return null; } };

function sameLock(a, b) {
  const pairs = LOCKFILES.map(name => [bytes(join(a, name)), bytes(join(b, name))]).filter(([x, y]) => x || y);
  return pairs.length > 0 && pairs.every(([x, y]) => x && y && x.equals(y));
}

// A private copy, never a link: a check that writes into a package must not change the seat's or the
// main checkout's. Where the disk can share blocks until they change, the copy costs next to nothing.
function copyTree(from, to) {
  const attempts = process.platform === "darwin" ? [["-cRPp"], ["-RPp"]] : [["-a", "--reflink=auto"], ["-a"]];
  const run = flags => new Promise(done => execFile("cp", [...flags, from, to], { timeout: 15 * 60_000 },
    (error, _out, stderr) => done(error ? String(stderr || error.message).trim().split("\n")[0] : "")));
  return run(attempts[0]).then(async error => {
    if (!error) return "";
    await remove(to);
    return run(attempts[1]);
  });
}

// A link in the copy may still lead back out. One into the original is turned to the copy, any other
// that leaves the check's folder means there is no private copy to offer.
async function closeLinks(from, to, dir) {
  const inside = (parent, path) => { const rel = relative(parent, path); return !rel.startsWith("..") && !isAbsolute(rel); };
  const links = await new Promise(done => execFile("find", [to, "-type", "l", "-print0"], { maxBuffer: 256 * 1024 * 1024 },
    (_error, out) => done(String(out).split("\0").filter(Boolean))));
  for (const link of links) {
    const target = readlinkSync(link);
    const at = resolve(dirname(link), target);
    if (inside(dir, at)) continue;
    if (!inside(from, at)) return `installed packages lead outside the project, to ${at}`;
    unlinkSync(link);
    symlinkSync(relative(dirname(link), join(to, relative(from, at))), link);
  }
  return "";
}

async function privateCopy(from, to, dir) {
  mkdirSync(dirname(to), { recursive: true });
  const real = realpathSync(from);
  const failed = await copyTree(real, to);
  return failed ? `the packages could not be copied: ${failed}` : closeLinks(real, to, dir);
}

// Neighbour checkouts the project declares it builds against, without their git folder.
async function copyNeighbours({ dir, repo, source, wanted }) {
  for (const entry of wanted) {
    const from = resolve(source, entry), to = resolve(repo, entry);
    const outside = relative(dir, to).startsWith("..") || !relative(repo, to).startsWith("..");
    if (isAbsolute(entry) || outside || !existsSync(from) || existsSync(to)) continue;
    const error = await privateCopy(from, to, dir);
    if (error) return error;
    await remove(join(to, ".git"));
  }
  return "";
}

// Packages come from a checkout whose lockfile is the same. A commit that changes the lockfile
// without an install anywhere would fail for a reason that is not in its code.
async function copyDependencies({ dir, repo, places }) {
  const files = git(["ls-files", "-z", "--", ...LOCKFILES.flatMap(n => [n, `**/${n}`])], repo).out.split("\0").filter(Boolean);
  mkdirSync(join(repo, ".git", "info"), { recursive: true });
  writeFileSync(join(repo, ".git", "info", "exclude"), "node_modules\n");
  for (const at of new Set(files.map(f => dirname(f)))) {
    const target = join(repo, at, "node_modules");
    const installed = places.filter(p => existsSync(join(p, at, "node_modules")));
    if (!installed.length || existsSync(target)) continue;
    const match = installed.find(p => sameLock(join(repo, at), join(p, at)));
    if (!match) return `the packages for ${at === "." ? "this commit" : at} are not installed on this machine`;
    const error = await privateCopy(join(match, at, "node_modules"), target, dir);
    if (error) return error;
  }
  return "";
}

/// An allow list, so no key, hub identity or agent socket of the seat reaches the check. The dead
/// RELAY_URL is there because without one the tools fall back to the hub on this machine.
/// This is not a sandbox: the check runs as the same user and can open files by their full path.
export function checkEnv({ dir, marker, busDir, env = process.env, home = homedir() }) {
  const out = {};
  for (const key of ["LANG", "LC_ALL", "LC_CTYPE", "TZ", "USER", "LOGNAME", "SHELL"]) if (env[key]) out[key] = env[key];
  const rustup = join(home, ".rustup");
  if (existsSync(rustup)) out.RUSTUP_HOME = rustup;
  return {
    ...out, TERM: "dumb",
    PATH: String(env.PATH || "/usr/bin:/bin").split(delimiter).filter(p => p && !p.includes("heavy-gate-shim")).join(delimiter),
    HOME: join(dir, "home"), TMPDIR: join(dir, "tmp"), AGENT_BUS_DIR: join(dir, "bus"),
    RELAY_URL: "http://127.0.0.1:9", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file",
    TRANTOR_HEAVY_GATE_BUS_DIR: busDir, TRANTOR_CHECK_ID: marker,
    // pnpm would otherwise install before it runs a script. Older and newer versions read different names.
    npm_config_verify_deps_before_run: "false", pnpm_config_verify_deps_before_run: "false",
  };
}

/// What the seat left out of its commit. Named in the result, never tested and never committed.
export function uncommitted(seatDir) {
  return git(["status", "--porcelain", "-z"], seatDir).out.split("\0").filter(l => /^.. /.test(l)).map(l => l.slice(3));
}

export function changedFiles(dir, base, sha) {
  return base ? git(["diff", "--name-only", "-z", `${base}...${sha}`], dir).out.split("\0").filter(Boolean) : [];
}

/// The commit the seat's own branch points at. Empty when the folder is not on that branch.
export function seatCommit(seatDir, seat) {
  const branch = git(["symbolic-ref", "--short", "HEAD"], seatDir);
  return branch.ok && branch.out === `seat/${seat}` ? git(["rev-parse", "HEAD"], seatDir).out : "";
}

/// The contract's base, or where the branch left the main line when the contract named none.
export function baseOf(seatDir, stated, sha) {
  const named = stated && git(["rev-parse", "--verify", "--quiet", `${stated}^{commit}`], seatDir);
  if (named?.ok) return named.out;
  for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/heads/main", "refs/heads/master"]) {
    const r = git(["merge-base", ref, sha], seatDir);
    if (r.ok) return r.out;
  }
  return "";
}

/// The commit before this work: where it started when that is known, but never earlier than the base.
export function workBase(seatDir, stated, start, sha) {
  const base = baseOf(seatDir, stated, sha);
  const before = (a, b) => git(["merge-base", "--is-ancestor", a, b], seatDir).ok;
  return start && before(start, sha) && (!base || before(base, start)) ? start : base;
}
