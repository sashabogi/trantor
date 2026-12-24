// Seat worktrees (#5403, #7760): one linked git worktree per seat under ~/.agent-bus/worktrees, and
// the project's own declaration of what such a worktree needs before it can build.
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { asString } from "./decode.mjs";
import { auditSeat, readReceipts } from "./harvest.mjs";
import { carryPublishedBase } from "./seat-base.mjs";
import { projectCommitAuthor, readConfig } from "./project.mjs";
import { stampSeatTrailer } from "./seat-trailer.mjs";
import { hasOwnTrailer } from "./unmerged.mjs";

export const DECLARATION_PATH = join(".trantor", "worktree.json");
export const PREFLIGHT_CAP_MS = 5 * 60 * 1000;
const PROVISION_MODES = new Set(["link", "stub", "operator"]);

export function safePathSegment(s) {
  return String(s).replace(/\.{2,}/g, "_").replace(/[^A-Za-z0-9_.-]/g, "_");
}

export function seatWorktreeDir(project, agent, home = homedir()) {
  return join(home, ".agent-bus", "worktrees", safePathSegment(project), safePathSegment(agent));
}

function gitRun(args, cwd) {
  return spawnSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 });
}

function gitOut(args, cwd) {
  const r = gitRun(args, cwd);
  return r.status === 0 ? String(r.stdout || "").trim() : "";
}

// Start a new contract from its pinned base unless that base is already in the seat's history.
// Unharvested commits are parked on harvest/<card-or-sha> before moving the seat branch.
export function alignSeatWorktree({ dir, project, agent, base, originDefaultHead = "", followUp = false, receiptsRoot, log = console.log }) {
  let branch = gitOut(["rev-parse", "--abbrev-ref", "HEAD"], dir);
  const expected = `seat/${agent}`;
  if (!/^[0-9a-f]{7,40}$/i.test(String(base || "")) ||
      spawnSync("git", ["cat-file", "-e", `${base}^{commit}`], { cwd: dir, stdio: "ignore", timeout: 8000 }).status !== 0)
    return { ok: false, reason: `base ${base || "(missing)"} is not a commit in ${dir}` };
  if (followUp && branch === expected) {
    const carried = carryPublishedBase({ dir, branch, base, publishedHead: originDefaultHead });
    if (carried?.merged) log(`merged contract base ${base} into ${branch}`);
    if (carried) return carried;
  }
  if (gitOut(["status", "--porcelain"], dir)) return { ok: false, reason: `refusing to reset dirty seat worktree ${dir}` };
  const parked = [];
  if (branch !== expected) {
    const tip = gitOut(["rev-parse", "HEAD"], dir);
    const savedRefs = gitOut(["for-each-ref", "--format=%(refname)", "refs/heads/harvest"], dir).split("\n").filter(Boolean);
    const alreadySaved = savedRefs.some(ref => spawnSync("git", ["merge-base", "--is-ancestor", tip, ref], { cwd: dir, stdio: "ignore", timeout: 8000 }).status === 0);
    const coveredByBase = spawnSync("git", ["merge-base", "--is-ancestor", tip, base], { cwd: dir, stdio: "ignore", timeout: 8000 }).status === 0;
    if (!alreadySaved && !coveredByBase) {
      const subject = gitOut(["show", "-s", "--format=%s", tip], dir);
      const key = subject.match(/#(\d+)/)?.[1] || tip.slice(0, 7);
      let name = `harvest/${key}`;
      const existing = gitOut(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], dir);
      if (existing && existing !== tip) name = `harvest/${key}-${tip.slice(0, 7)}`;
      const save = spawnSync("git", ["update-ref", `refs/heads/${name}`, tip], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 });
      if (save.status !== 0) return { ok: false, reason: `could not park ${tip.slice(0, 7)} at ${name}: ${String(save.stderr || "git update-ref failed").trim()}` };
      parked.push(name);
    }
    const checkout = spawnSync("git", ["checkout", expected], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 });
    if (checkout.status !== 0) return { ok: false, reason: `could not check out ${expected}: ${String(checkout.stderr || checkout.stdout || "git checkout failed").trim()}` };
    branch = expected;
  }
  if (spawnSync("git", ["merge-base", "--is-ancestor", base, "HEAD"], { cwd: dir, stdio: "ignore", timeout: 8000 }).status === 0) {
    log(`${branch} branch already contains base ${base}; keeping ${dir} at its current tip`);
    return { ok: true, to: gitOut(["rev-parse", "HEAD"], dir), parked: parked.join(", ") };
  }

  // #17384: a published base may advance the seat only by fast-forward; divergence needs review.
  if (originDefaultHead && gitRun(["merge-base", "--is-ancestor", base, originDefaultHead], dir).status === 0) {
    if (gitRun(["merge-base", "--is-ancestor", "HEAD", base], dir).status !== 0)
      return { ok: false, reason: `unmerged seat commits in ${dir}; HEAD is not an ancestor of base ${base}` };
    const advance = gitRun(["merge", "--ff-only", base], dir);
    if (advance.status !== 0)
      return { ok: false, reason: `could not fast-forward to ${base}: ${String(advance.stderr || advance.stdout || "git merge failed").trim()}` };
    log(`${branch} fast-forwarded to contract base ${base}`);
    return { ok: true, to: gitOut(["rev-parse", "HEAD"], dir), parked: parked.join(", ") };
  }

  const receipts = readReceipts(project, receiptsRoot);
  const audit = auditSeat(dir, { branch, targetRef: base, receipts });
  const candidates = audit.unharvested.filter(commit => gitRun(["merge-base", "--is-ancestor", commit.sha, base], dir).status !== 0);
  const trailersBySha = new Map();
  if (candidates.length) {
    const raw = gitOut(["log", "--no-walk", "--format=%H%x1f%(trailers:key=Trantor-Seat,valueonly,separator=;)", ...candidates.map(c => c.sha)], dir);
    for (const line of raw.split("\n")) {
      const [sha, values = ""] = line.split("\x1f");
      if (sha) trailersBySha.set(sha, values.split(";").map(v => v.trim()).filter(Boolean));
    }
  }
  const worktreeCommits = new Set();
  for (const line of gitOut(["log", "-g", "--max-count=2000", "--format=%H%x1f%gs", branch], dir).split("\n")) {
    const [sha, action = ""] = line.split("\x1f");
    if (sha && /^commit(?::| \()/.test(action)) worktreeCommits.add(sha);
  }
  const ownUnharvested = candidates.filter(commit => {
    const trailers = trailersBySha.get(commit.sha) || [];
    return trailers.length ? hasOwnTrailer(trailers, agent, project) : worktreeCommits.has(commit.sha);
  });
  for (const commit of ownUnharvested) {
    const refs = gitOut(["for-each-ref", "--format=%(refname)", "refs/heads/harvest"], dir).split("\n").filter(Boolean);
    const saved = refs.some(ref => spawnSync("git", ["merge-base", "--is-ancestor", commit.sha, ref], { cwd: dir, stdio: "ignore", timeout: 8000 }).status === 0);
    if (saved) continue;
    const subjectCard = commit.subject.match(/#(\d+)/)?.[1];
    const key = subjectCard || commit.sha.slice(0, 7);
    let name = `harvest/${key}`;
    const existing = gitOut(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`], dir);
    if (existing && existing !== commit.sha) name = `harvest/${key}-${commit.sha.slice(0, 7)}`;
    const save = spawnSync("git", ["update-ref", `refs/heads/${name}`, commit.sha], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 });
    if (save.status !== 0) return { ok: false, reason: `could not park ${commit.sha.slice(0, 7)} at ${name}: ${String(save.stderr || "git update-ref failed").trim()}` };
    parked.push(name);
  }
  const reset = spawnSync("git", ["reset", "--hard", base], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 15000 });
  if (reset.status !== 0) return { ok: false, reason: `could not align to ${base}: ${String(reset.stderr || reset.stdout || "git reset failed").trim()}` };
  const uniqueParked = [...new Set(parked)];
  if (uniqueParked.length) log(`saved unharvested commits at ${uniqueParked.join(", ")}`);
  return { ok: true, to: gitOut(["rev-parse", "HEAD"], dir), parked: uniqueParked.join(", ") };
}

// Returns { dir, created }: dir is the seat worktree, or sourceDir when no worktree applies
// (non-git source, opt-out, or a creation failure — loud, never fatal: stale beats broken).
export function ensureSeatWorktree({ sourceDir, project, agent, home, env = process.env, commitAuthor, log = console.log }) {
  if (env.TRANTOR_NO_WORKTREE === "1") return { dir: sourceDir, created: false };
  const resolvedHome = home ?? homedir();
  const root = gitOut(["-C", sourceDir, "rev-parse", "--show-toplevel"], sourceDir);
  if (!root) return { dir: sourceDir, created: false };

  spawnSync("git", ["-C", root, "worktree", "prune"], { stdio: "ignore", timeout: 8000 });
  const seatDir = seatWorktreeDir(project, agent, resolvedHome);
  const configEnv = home && home !== homedir() && env === process.env
    ? { ...env, HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus") }
    : env;
  const author = commitAuthor === undefined
    ? projectCommitAuthor(project, configEnv, resolvedHome)
    : commitAuthor;
  const sharedFiles = readConfig(configEnv, resolvedHome).sharedFiles ?? "link";
  const branch = `seat/${agent}`;
  if (existsSync(seatDir)) {
    const ok = gitOut(["-C", seatDir, "rev-parse", "--is-inside-work-tree"], seatDir) === "true";
    if (ok) {
      // #5403: refresh only a CLEAN tree — a dirty tree is a seat's unintegrated work and a
      // diverged branch is a decision; refreshing must eat neither.
      const dirty = gitOut(["-C", seatDir, "status", "--porcelain"], seatDir);
      if (dirty === "") {
        const head = gitOut(["-C", root, "rev-parse", "HEAD"], root);
        const ff = head && spawnSync("git", ["-C", seatDir, "merge", "--ff-only", head], { stdio: "ignore", timeout: 15000 });
        if (ff && ff.status === 0) log(`\x1b[2m[runner]\x1b[0m ${branch} worktree refreshed to ${head.slice(0, 7)}`);
        else log(`\x1b[33m[runner]\x1b[0m ${branch} worktree diverged from main HEAD — left as-is (integrate or reset it)`);
      } else {
        log(`\x1b[33m[runner]\x1b[0m ${branch} worktree has uncommitted work — not refreshed`);
      }
      shareSeatFiles(root, seatDir, sharedFiles, log);
      stampSeat(seatDir, { agent, project, commitAuthor: author, log });
      return { dir: seatDir, created: false, root, dirty: dirty !== "" };
    }
    log(`\x1b[33m[runner]\x1b[0m worktree path exists but is not a git worktree: ${seatDir} — using ${sourceDir}`);
    return { dir: sourceDir, created: false };
  }

  try { mkdirSync(dirname(seatDir), { recursive: true }); } catch {}

  // Fast-forward the base branch before branching, so the worktree builds against latest main (#5403).
  const base = gitOut(["-C", root, "rev-parse", "--abbrev-ref", "HEAD"], root);
  if (base) {
    const remote = gitOut(["-C", root, "rev-parse", "--abbrev-ref", `${base}@{upstream}`], root);
    if (remote) {
      const ff = spawnSync("git", ["-C", root, "merge", "--ff-only", remote], { stdio: "ignore", timeout: 15000 });
      if (ff && ff.status === 0) log(`\x1b[2m[runner]\x1b[0m ${base} fast-forwarded to ${remote}`);
    }
  }

  // #12269: a branch that already exists is the seat's history — down removed the worktree, not
  // the branch. Reset it to HEAD only when it holds nothing HEAD lacks (fully harvested); else
  // re-create at the branch tip so a re-upped seat name reuses the freed worktree with its commits.
  const branchTip = gitOut(["-C", root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], root);
  const add = ["worktree", "add"];
  let reuseBranch = false;
  if (branchTip) {
    const merged = spawnSync("git", ["-C", root, "merge-base", "--is-ancestor", branch, "HEAD"], { stdio: "ignore", timeout: 8000 }).status === 0;
    if (merged) add.push("--no-track", "-B", branch, seatDir, "HEAD");
    else { add.push(seatDir, branch); reuseBranch = true; }
  } else {
    add.push("--no-track", "-B", branch, seatDir, "HEAD");
  }
  const r = spawnSync("git", ["-C", root, ...add], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000,
  });
  if (r.status === 0) {
    if (reuseBranch) log(`\x1b[2m[runner]\x1b[0m ${branch} re-created at its own tip (${branchTip.slice(0, 7)}) — unintegrated commits kept`);
    // branch.<b>.base names the real base for the Review lens; push.autoSetupRemote makes the
    // first plain push set its upstream (#5403).
    if (base) spawnSync("git", ["-C", seatDir, "config", `branch.${branch}.base`, base], { stdio: "ignore", timeout: 5000 });
    const pushAuto = gitOut(["-C", seatDir, "config", "--get", "push.autoSetupRemote"], seatDir);
    if (!pushAuto) spawnSync("git", ["-C", seatDir, "config", "push.autoSetupRemote", "true"], { stdio: "ignore", timeout: 5000 });
    shareSeatFiles(root, seatDir, sharedFiles, log);
    stampSeat(seatDir, { agent, project, commitAuthor: author, log });
    return { dir: seatDir, created: true, root, dirty: false };
  }
  if (reuseBranch) {
    const reason = String(r.stderr || "").trim().split("\n")[0] || "git worktree add failed";
    log(`\x1b[33m[runner]\x1b[0m ${branch} holds unintegrated commits and could not be re-created (${reason}) — using ${sourceDir} rather than resetting the branch`);
    return { dir: sourceDir, created: false };
  }
  log(`\x1b[33m[runner]\x1b[0m could not create ${branch} worktree — using ${sourceDir}`);
  return { dir: sourceDir, created: false };
}

function dependencyLockMismatch(sourceDir, seatDir) {
  let found = false;
  for (const name of ["pnpm-lock.yaml", "package-lock.json"]) {
    const source = join(sourceDir, name), seat = join(seatDir, name);
    const sourceExists = existsSync(source), seatExists = existsSync(seat);
    if (!sourceExists && !seatExists) continue;
    if (!sourceExists || !seatExists) return `${name} missing in ${sourceExists ? "seat" : "main checkout"}`;
    if (!readFileSync(source).equals(readFileSync(seat))) return `${name} differs from main checkout`;
    found = true;
  }
  return found ? "" : "no pnpm-lock.yaml or package-lock.json to compare";
}

// Discover package directories from Git, without walking dependency trees or following directory links.
function shareSeatFiles(root, seatDir, sharedFiles, log) {
  const decl = readWorktreeDeclaration(root);
  const mode = decl?.sharedFiles ?? sharedFiles;
  if (!["link", "clone", "off"].includes(mode)) {
    log("shared files: sharedFiles must be link|clone|off; sharing skipped");
    return;
  }
  if (mode === "off") return;
  const listing = gitRun(["ls-files", "-z"], root);
  if (listing.status !== 0) { log("shared files: could not list project paths"); return; }
  const dirs = new Set(["."]);
  for (const file of listing.stdout.split("\0").filter(Boolean)) {
    for (let dir = dirname(file); dir !== "."; dir = dirname(dir)) dirs.add(dir);
  }
  const common = gitOut(["rev-parse", "--path-format=absolute", "--git-common-dir"], seatDir);
  if (!common) { log("shared files: could not locate Git excludes"); return; }
  const exclude = join(common, "info", "exclude");
  const existing = existsSync(exclude) ? readFileSync(exclude, "utf8") : "";
  const patterns = [".env", ".env.*", "node_modules"];
  const missing = patterns.filter(p => !existing.split("\n").includes(p));
  mkdirSync(dirname(exclude), { recursive: true });
  if (missing.length) appendFileSync(exclude, `\n${missing.join("\n")}\n`);
  for (const dir of dirs) {
    const parts = dir === "." ? [] : dir.split("/");
    if (parts.some((_, i) => isSymlink(join(root, ...parts.slice(0, i + 1))) ||
        isSymlink(join(seatDir, ...parts.slice(0, i + 1))))) continue;
    const sourceDir = join(root, dir);
    if (!existsSync(sourceDir)) continue;
    for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
      const envFile = entry.name === ".env" || entry.name.startsWith(".env.");
      if (!envFile && entry.name !== "node_modules") continue;
      if (envFile && (!entry.isFile() && !entry.isSymbolicLink())) continue;
      if (/\.(example|sample|template)$/.test(entry.name)) continue;
      const path = join(dir, entry.name);
      const source = join(root, path), at = join(seatDir, path);
      if (!existsSync(source) || existsSync(at) || isSymlink(at)) continue;
      if (gitRun(["ls-files", "--error-unmatch", "--", path], seatDir).status === 0) continue;
      if (decl?.provision.some(p => p.path === path)) continue;
      try {
        if (entry.name === "node_modules" && mode === "link") {
          const mismatch = dependencyLockMismatch(sourceDir, dirname(at));
          if (mismatch) { log(`shared files: ${path}: skipped link (${mismatch})`); continue; }
        }
        mkdirSync(dirname(at), { recursive: true });
        if (mode === "clone") cpSync(source, at, { recursive: true, verbatimSymlinks: true, force: false, errorOnExist: true });
        else symlinkSync(source, at);
        log(`shared files: ${path} (${mode})`);
      } catch (e) { log(`shared files: ${path}: ${e.message}`); }
    }
  }
}

export function applySeatCommitAuthor(seatDir, author) {
  const gitDir = gitOut(["rev-parse", "--path-format=absolute", "--git-dir"], seatDir);
  const common = gitOut(["rev-parse", "--path-format=absolute", "--git-common-dir"], seatDir);
  if (!gitDir || !common) return { ok: false, reason: `${seatDir} is not a git worktree` };
  if (gitDir === common) return { ok: false, reason: `${seatDir} is the main checkout, not a seat worktree` };

  const worktreeConfig = join(gitDir, "config.worktree");
  if (!author) {
    if (!existsSync(worktreeConfig)) return { ok: true, applied: false };
    if (gitOut(["config", "--bool", "--get", "extensions.worktreeConfig"], seatDir) !== "true") {
      return { ok: true, applied: false };
    }
    let cleared = false;
    for (const key of ["user.name", "user.email"]) {
      if (gitRun(["config", "--worktree", "--get", key], seatDir).status === 0) {
        const u = gitRun(["config", "--worktree", "--unset-all", key], seatDir);
        if (u.status !== 0) return { ok: false, reason: String(u.stderr || `could not unset worktree ${key}`).trim() };
        cleared = true;
      }
    }
    return { ok: true, applied: false, cleared };
  }

  const name = (asString(author.name) ?? "").trim();
  const email = (asString(author.email) ?? "").trim();
  if (!name || !email || /[\r\n\0]/.test(name) || /[\r\n\0]/.test(email)) {
    return { ok: false, reason: "commitAuthor requires non-empty name and email" };
  }

  if (gitOut(["config", "--bool", "--get", "extensions.worktreeConfig"], seatDir) !== "true") {
    const enable = gitRun(["config", "extensions.worktreeConfig", "true"], seatDir);
    if (enable.status !== 0) {
      return { ok: false, reason: String(enable.stderr || "could not enable extensions.worktreeConfig").trim() };
    }
  }

  const setKey = (key, value) => {
    let r = gitRun(["config", "--worktree", key, value], seatDir);
    if (r.status !== 0 && gitOut(["config", "--get", "core.repositoryformatversion"], seatDir) === "0") {
      gitRun(["config", "core.repositoryformatversion", "1"], seatDir);
      r = gitRun(["config", "--worktree", key, value], seatDir);
    }
    return r;
  };

  for (const [key, value] of [["user.name", name], ["user.email", email]]) {
    const r = setKey(key, value);
    if (r.status !== 0) {
      return { ok: false, reason: String(r.stderr || `could not set worktree ${key}`).trim() };
    }
  }
  return { ok: true, applied: true, name, email };
}

// #15773/#15885: stamp Trantor-Seat trailer and optional per-project commit author; loud, never fatal.
function stampSeat(seatDir, { agent, project, commitAuthor, log }) {
  const stamp = stampSeatTrailer(seatDir, { agent, project });
  if (!stamp.ok) log(`\x1b[33m[runner]\x1b[0m seat commits stay unattributed: ${stamp.reason}`);
  const author = applySeatCommitAuthor(seatDir, commitAuthor);
  if (!author.ok) log(`\x1b[33m[runner]\x1b[0m seat commit author not applied: ${author.reason}`);
}

// #12269: explicit cleanup can remove a stopped seat's worktree; down preserves it. The branch always stays; a tree with
// uncommitted changes is kept and named — git's own refusal is the race-free dirty check.
export function removeSeatWorktree({ project, agent, home = homedir(), env = process.env, dry = false }) {
  const path = seatWorktreeDir(project, agent, home);
  if (!existsSync(path)) return { status: "absent", path };
  if (env?.CREW_NO_PROC_KILL === "1") return { status: "kept", path, reason: "CREW_NO_PROC_KILL=1 (process kill and removals guarded)" };
  if (dry) return { status: "would-remove", path };
  const r = spawnSync("git", ["-C", path, "worktree", "remove", path], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60000,
  });
  if (r.status === 0) return { status: "removed", path };
  const dirty = spawnSync("git", ["-C", path, "status", "--porcelain"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000,
  }).stdout || "";
  if (dirty.trim()) return { status: "kept", path, reason: "uncommitted changes" };
  return { status: "kept", path, reason: String(r.stderr || "git worktree remove failed").trim().split("\n")[0] };
}

// The declaration: { link: [<relative sibling path>], provision: [{ path, mode, template? }],
// preflight: "<shell command>" }. null when the project declares nothing (unchanged behaviour).
export function readWorktreeDeclaration(root) {
  const file = join(root, DECLARATION_PATH);
  if (!existsSync(file)) return null;
  let raw;
  try { raw = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { return { link: [], provision: [], sharedFiles: "off", preflight: "", problems: [`${DECLARATION_PATH}: not valid JSON (${e.message})`] }; }
  const problems = [];
  let sharedFiles = raw.sharedFiles;
  if (sharedFiles !== undefined && !["link", "clone", "off"].includes(sharedFiles)) {
    problems.push(`${DECLARATION_PATH}: "sharedFiles" must be link|clone|off`);
    sharedFiles = "off";
  }
  const linkRaw = raw.link ?? [];
  if (!Array.isArray(linkRaw)) problems.push(`${DECLARATION_PATH}: "link" must be an array of relative paths`);
  const link = (Array.isArray(linkRaw) ? linkRaw : []).map((v) => String(v ?? "")).filter(Boolean);
  const provision = [];
  for (const p of Array.isArray(raw.provision) ? raw.provision : []) {
    const path = String(p?.path ?? "");
    const mode = String(p?.mode ?? "");
    if (!path) { problems.push(`${DECLARATION_PATH}: a provision entry has no "path"`); continue; }
    if (!PROVISION_MODES.has(mode)) { problems.push(`${DECLARATION_PATH}: ${path}: mode must be link|stub|operator`); continue; }
    provision.push({ path, mode, template: String(p.template ?? "") });
  }
  const preflight = String(raw.preflight ?? "").trim();
  return { link, provision, sharedFiles, preflight, problems };
}

function inside(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function linkOne(target, at) {
  if (existsSync(at) || isSymlink(at)) {
    const current = isSymlink(at) ? resolve(dirname(at), readlinkSync(at)) : "";
    return current === resolve(target) ? "kept" : "occupied";
  }
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at);
  return "linked";
}

function isSymlink(p) {
  try { return lstatSync(p).isSymbolicLink(); } catch { return false; }
}

// Applies a declaration to one seat worktree. Sibling links land where the SAME relative path
// resolves from the worktree; a declared file is linked or stubbed, never copied; "operator"
// entries are only named. Returns what happened, per entry, so up and the runner can print it.
export function applyWorktreeDeclaration(decl, { root, seatDir }) {
  const out = { linked: [], provisioned: [], operator: [], problems: [...(decl.problems || [])] };
  for (const entry of decl.link) {
    const target = resolve(root, entry);
    if (isAbsolute(entry) || inside(root, target)) { out.problems.push(`link ${entry}: must be a relative path outside the repo (a sibling checkout)`); continue; }
    if (!existsSync(target)) { out.problems.push(`link ${entry}: sibling checkout missing at ${target}`); continue; }
    const at = resolve(seatDir, entry);
    if (inside(seatDir, at)) { out.problems.push(`link ${entry}: resolves inside the worktree`); continue; }
    const how = linkOne(target, at);
    if (how === "occupied") out.problems.push(`link ${entry}: ${at} exists and is not a link to ${target}`);
    else out.linked.push(`${entry} -> ${target}${how === "kept" ? " (already linked)" : ""}`);
  }
  for (const p of decl.provision) {
    const at = resolve(seatDir, p.path);
    if (isAbsolute(p.path) || !inside(seatDir, at) || at === seatDir) { out.problems.push(`provision ${p.path}: must be a relative path inside the repo`); continue; }
    if (p.mode === "operator") { out.operator.push(`${p.path}: operator step — put the real file at ${at}`); continue; }
    const tracked = spawnSync("git", ["-C", seatDir, "ls-files", "--error-unmatch", "--", p.path], { stdio: "ignore", timeout: 8000 }).status === 0;
    if (tracked) { out.problems.push(`provision ${p.path}: tracked in git, nothing to provision`); continue; }
    const ignored = spawnSync("git", ["-C", seatDir, "check-ignore", "-q", "--", p.path], { stdio: "ignore", timeout: 8000 }).status === 0;
    const note = ignored ? "" : " (not gitignored — the seat will see it as an untracked change)";
    if (p.mode === "link") {
      const source = resolve(root, p.path);
      if (!existsSync(source)) { out.problems.push(`provision ${p.path}: mode link but ${source} is missing in the main checkout`); continue; }
      const how = linkOne(source, at);
      if (how === "occupied") out.problems.push(`provision ${p.path}: ${at} exists and is not a link to ${source}`);
      else out.provisioned.push(`${p.path}: linked to ${source}${how === "kept" ? " (already)" : ""}${note}`);
      continue;
    }
    if (existsSync(at) || isSymlink(at)) { out.provisioned.push(`${p.path}: already present (kept)`); continue; }
    let body = "";
    if (p.template) {
      const tpl = resolve(root, p.template);
      if (!existsSync(tpl)) { out.problems.push(`provision ${p.path}: template ${p.template} missing in the repo`); continue; }
      body = readFileSync(tpl, "utf8");
    }
    mkdirSync(dirname(at), { recursive: true });
    writeFileSync(at, body);
    out.provisioned.push(`${p.path}: stubbed${p.template ? ` from ${p.template}` : " (empty)"}${note}`);
  }
  return out;
}

export function provisioningLines(applied, { prefix = "" } = {}) {
  const lines = [];
  for (const l of applied.linked) lines.push(`${prefix}linked ${l}`);
  for (const l of applied.provisioned) lines.push(`${prefix}provisioned ${l}`);
  for (const l of applied.operator) lines.push(`${prefix}OPERATOR ${l}`);
  for (const l of applied.problems) lines.push(`${prefix}✗ ${l}`);
  return lines;
}

const TAIL_LINES = 20;

// Runs the declared preflight once, in the given worktree, under a hard cap. The last lines of
// output are the whole report: the orchestrator needs what failed, not a transcript.
export function runPreflight(command, { seatDir, capMs = PREFLIGHT_CAP_MS, env = process.env }) {
  const started = Date.now();
  const r = spawnSync("/bin/sh", ["-c", command], {
    cwd: seatDir, encoding: "utf8", env, timeout: capMs, killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"], maxBuffer: 16 * 1024 * 1024,
  });
  const timedOut = r.error?.code === "ETIMEDOUT" || (r.signal === "SIGKILL" && Date.now() - started >= capMs);
  const output = `${r.stdout || ""}${r.stderr || ""}`.split("\n").filter((l) => l.trim());
  const tail = output.slice(-TAIL_LINES);
  if (timedOut) tail.push(`preflight killed after ${Math.round(capMs / 1000)}s cap`);
  else if (r.error) tail.push(`could not run preflight: ${r.error.message}`);
  const ok = !r.error && r.status === 0;
  return { ok, timedOut, status: r.status, tail, durationMs: Date.now() - started, command };
}

export function preflightLine(result) {
  if (result.ok) return `preflight ok (${result.command}, ${Math.round(result.durationMs / 1000)}s)`;
  return `preflight failed: ${result.tail.join("\n")}`;
}

// #15736: a seat worktree is a fresh checkout — on a remote machine nobody ran an install, and that
// machine may have no global pnpm. When the repo has a pnpm lockfile and no node_modules, install
// with pnpm if present, else through npx at the version packageManager pins (default 9). Async and
// capped: the seat starts regardless, and the caller reports a failure once.
export const DEPS_INSTALL_CAP_MS = 5 * 60 * 1000;

export function depsInstallPlan(seatDir, { env = process.env, hasPnpm } = {}) {
  if (env.TRANTOR_NO_DEPS_INSTALL === "1") return { skip: "TRANTOR_NO_DEPS_INSTALL=1" };
  if (!existsSync(join(seatDir, "pnpm-lock.yaml"))) return { skip: "no pnpm-lock.yaml" };
  if (existsSync(join(seatDir, "node_modules"))) return { skip: "node_modules present" };
  let version = "9";
  try {
    const pm = String(JSON.parse(readFileSync(join(seatDir, "package.json"), "utf8")).packageManager || "");
    const m = pm.match(/^pnpm@([0-9][0-9A-Za-z.+-]*)/);
    if (m) version = m[1].split("+")[0];
  } catch {}
  const pnpm = hasPnpm ?? spawnSync("pnpm", ["--version"], { stdio: "ignore", env, timeout: 8000 }).status === 0;
  const args = ["install", "--frozen-lockfile", "--ignore-scripts"];
  return pnpm ? { cmd: "pnpm", args } : { cmd: "npx", args: ["-y", `pnpm@${version}`, ...args] };
}

export function installSeatDeps(seatDir, { env = process.env, capMs = DEPS_INSTALL_CAP_MS, plan } = {}) {
  const p = plan || depsInstallPlan(seatDir, { env });
  if (p.skip) return Promise.resolve({ ok: true, skipped: p.skip });
  const command = [p.cmd, ...p.args].join(" ");
  return new Promise((done) => {
    let tail = "", timedOut = false, settled = false;
    const finish = (r) => { if (!settled) { settled = true; clearTimeout(timer); done({ command, ...r }); } };
    let child;
    try {
      child = spawn(p.cmd, p.args, { cwd: seatDir, env: { ...env, CI: "1" }, stdio: ["ignore", "pipe", "pipe"], detached: true });
    } catch (e) { return finish({ ok: false, reason: e.message }); }
    const keep = (b) => { tail = (tail + b).slice(-2000); };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    // npx → node → pnpm: kill the whole group, or a grandchild holds the pipes open past the cap.
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      finish({ ok: false, reason: `killed after ${capMs / 1000}s cap` });
    }, capMs);
    child.on("error", (e) => finish({ ok: false, reason: e.message }));
    child.on("close", (code) => {
      if (code === 0 && !timedOut) return finish({ ok: true });
      const last = tail.split("\n").map((l) => l.trim()).filter(Boolean).slice(-1)[0] || "";
      finish({ ok: false, reason: timedOut ? `killed after ${capMs / 1000}s cap` : `exit ${code}${last ? `: ${last.slice(0, 160)}` : ""}` });
    });
  });
}
