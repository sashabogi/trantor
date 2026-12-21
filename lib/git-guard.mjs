import { isMain } from "./is-main.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { checkoutFor, PROJECT_MARKER, resolveHub, resolveProject, worktreeProject } from "./project.mjs";
import { ownerIdentity } from "./enroll.mjs";
import { z } from "zod";
import { sfetch } from "./signed-fetch.mjs";

const landing = z.enum(["auto", "review", "click"]);
const actions = z.strictObject({ land: landing, integrate: landing, push: z.enum(["autonomy", "click"]) });
const overrides = z.strictObject({
  orchestrator: actions.partial().optional(), mixed: actions.partial().optional(), developer: actions.partial().optional(),
});
const mode = z.enum(["orchestrator", "mixed", "developer"]);
export const gitPolicyUpdate = z.strictObject({ mode, overrides, revision: z.number().int().nonnegative() });
const storedPolicy = gitPolicyUpdate.extend({ updatedBy: z.string().nullable(), updatedAtMs: z.number().int().nonnegative().nullable() });
const policyEnvelope = storedPolicy.extend({ effective: actions.optional() });
const defaults = {
  orchestrator: { land: "auto", integrate: "auto", push: "autonomy" },
  mixed: { land: "review", integrate: "review", push: "click" },
  developer: { land: "click", integrate: "click", push: "click" },
};

export function gitPolicy(value) {
  const parsed = policyEnvelope.safeParse(value);
  const policy = parsed.success ? storedPolicy.parse({ mode: parsed.data.mode, overrides: parsed.data.overrides,
    revision: parsed.data.revision, updatedBy: parsed.data.updatedBy, updatedAtMs: parsed.data.updatedAtMs })
    : { mode: "developer", overrides: {}, revision: 0, updatedBy: null, updatedAtMs: null };
  return { ...policy, effective: { ...defaults[policy.mode], ...policy.overrides[policy.mode] } };
}

export async function readGitPolicy({ hub, project, identity, fetchImpl = sfetch, strict = false }) {
  try {
    const res = await fetchImpl(`${hub}/projects/${encodeURIComponent(project)}/git-policy`, {
      signal: AbortSignal.timeout(10000),
    }, identity);
    if (!res.ok) throw new Error(`hub returned HTTP ${res.status}`);
    const parsed = storedPolicy.extend({ effective: actions }).safeParse(await res.json());
    if (!parsed.success) throw new Error("hub returned an invalid git policy");
    return gitPolicy(storedPolicy.parse({ mode: parsed.data.mode, overrides: parsed.data.overrides,
      revision: parsed.data.revision, updatedBy: parsed.data.updatedBy, updatedAtMs: parsed.data.updatedAtMs }));
  } catch (error) {
    if (strict) throw error;
    // A hub outage must never grant permission to change the operator's checkout.
    return gitPolicy(null);
  }
}

export const GIT_POLICY_CACHE_MS = 60_000;
const guardConfig = z.strictObject({ project: z.string().min(1), checkout: z.string().min(1) });
const cacheSchema = z.strictObject({ project: z.string(), fetchedAtMs: z.number().int(), policy: policyEnvelope });
const marker = "# Trantor managed git landing guard";
const modulePath = fileURLToPath(import.meta.url);
const shellQuote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const runGit = (repo, args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const commonDir = repo => runGit(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
const rootDir = repo => realpathSync(runGit(repo, ["rev-parse", "--show-toplevel"]));
const isSeat = repo => worktreeProject(repo) && runGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"]).startsWith("seat/");
const configPath = repo => join(commonDir(repo), "trantor-git-guard.json");
const cachePath = repo => join(commonDir(repo), "trantor-git-policy.json");

function readGuard(repo) {
  try { return guardConfig.parse(JSON.parse(readFileSync(configPath(repo), "utf8"))); }
  catch { return null; }
}

function atomicJson(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}

function operatorCheckout(repo) {
  const config = readGuard(repo);
  const root = rootDir(repo);
  const common = commonDir(repo);
  for (const candidate of new Set([root, config?.checkout, dirname(common)])) {
    if (!candidate) continue;
    try {
      const marker = z.object({ operatorCheckout: z.string().min(1) }).parse(
        JSON.parse(readFileSync(join(candidate, PROJECT_MARKER), "utf8")));
      if (!isAbsolute(marker.operatorCheckout)) continue;
      const checkout = realpathSync(marker.operatorCheckout);
      if (commonDir(checkout) === common) return checkout;
    } catch { /* Missing registration leaves the reference hook off. */ }
  }
  return null;
}

export function checkoutRole(repo) {
  const root = rootDir(repo);
  const checkout = operatorCheckout(repo);
  if (checkout === root) return "operator";
  if (isSeat(root)) return "seat";
  return checkout ? "integration" : "unknown";
}

export function cacheGitPolicy(repo, project, policy, now = Date.now()) {
  atomicJson(cachePath(repo), { project, policy: gitPolicy(policy), fetchedAtMs: now });
}

function freshCachedGitPolicy(repo, now) {
  try {
    const config = readGuard(repo);
    const cached = cacheSchema.parse(JSON.parse(readFileSync(cachePath(repo), "utf8")));
    if (!config || cached.project !== config.project || cached.fetchedAtMs > now || now - cached.fetchedAtMs > GIT_POLICY_CACHE_MS) return null;
    return gitPolicy(cached.policy);
  } catch {
    return null;
  }
}

export function cachedGitPolicy(repo, now = Date.now()) {
  return freshCachedGitPolicy(repo, now) || gitPolicy(null);
}

function hookGitPolicy(repo) {
  const cached = freshCachedGitPolicy(repo, Date.now());
  if (cached) return { policy: cached };
  const project = readGuard(repo)?.project;
  let cause = "missing guard project configuration";
  for (let attempt = 0; project && attempt < 2; attempt++) {
    try {
      const output = execFileSync(process.execPath, [modulePath, "refresh-hook", project], {
        cwd: repo, encoding: "utf8", timeout: 5000, killSignal: "SIGKILL",
        stdio: ["ignore", "pipe", "pipe"],
      });
      const policy = gitPolicy(policyEnvelope.parse(JSON.parse(output)));
      cacheGitPolicy(repo, project, policy);
      return { policy };
    } catch (error) {
      // Never cache a failed refresh or reuse expired permissions.
      cause = error.code === "ETIMEDOUT" ? "timeout after 5s" : error.stderr?.trim() || error.message;
    }
  }
  return { error: `Couldn't confirm the git policy with the hub: ${cause}; retry` };
}

export function installGitGuard(repo, project) {
  const checkout = rootDir(repo);
  if (isSeat(checkout)) throw new Error("Install the git guard in the operator's checkout, not a seat worktree");
  const existing = readGuard(repo);
  if (existing && existing.checkout !== checkout) throw new Error("Git guard already belongs to another operator checkout");
  const version = /git version (\d+)\.(\d+)/.exec(runGit(repo, ["--version"]));
  if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 28)) {
    throw new Error("Git landing guard requires Git 2.28 or newer");
  }
  const common = commonDir(repo);
  const hook = resolve(repo, runGit(repo, ["rev-parse", "--git-path", "hooks/reference-transaction"]));
  if (!hook.startsWith(common + sep) && !hook.startsWith(checkout + sep)) {
    throw new Error("Git guard cannot replace a shared external core.hooksPath");
  }
  mkdirSync(dirname(hook), { recursive: true });
  const previous = existsSync(hook) ? readFileSync(hook, "utf8") : "";
  const backup = `${hook}.trantor-original`;
  if (previous && !previous.includes(marker)) {
    if (existsSync(backup)) throw new Error("Git guard hook backup already exists; preserve it before reinstalling");
    renameSync(hook, backup);
  }
  atomicJson(configPath(repo), { project, checkout });
  const script = `#!/bin/sh\n${marker}\nif [ "$1" = prepared ] && [ -n "\${TRANTOR_AGENT_IDENTITY:-}\${RELAY_SESSION:-}" ]; then\n  updates=$(cat)\n  printf '%s\\n' "$updates" | ${shellQuote(process.execPath)} ${shellQuote(modulePath)} hook "$1" || exit $?\n  if [ -x ${shellQuote(backup)} ]; then printf '%s\\n' "$updates" | ${shellQuote(backup)} "$@"; exit $?; fi\nfi\nif [ -x ${shellQuote(backup)} ]; then exec ${shellQuote(backup)} "$@"; fi\n`;
  const temp = `${hook}.${process.pid}.tmp`;
  writeFileSync(temp, script, { mode: 0o755 });
  renameSync(temp, hook);
  return { checkout, hook };
}

export function refreshLocalGitPolicy(project, policy, repo = checkoutFor(project)) {
  if (!repo) return;
  installGitGuard(repo, project);
  cacheGitPolicy(repo, project, policy);
}

export function landingVerdict(policy, { action = "land", review = null, tip = null } = {}) {
  const current = gitPolicy(policy);
  const rule = current.effective[action];
  const label = current.mode[0].toUpperCase() + current.mode.slice(1);
  if (rule === "click") return { allowed: false, reason: `${label} mode: land from the sidebar (${action})` };
  if (rule === "review" && !(review?.reviewed && review.merge && tip && review.tip === tip)) {
    return { allowed: false, reason: `${label} mode: ${action} requires every hunk approved at the current tip` };
  }
  return { allowed: true };
}

export function referenceVerdict(repo, phase, env = process.env, updates = "") {
  if (phase !== "prepared" || !(env.TRANTOR_AGENT_IDENTITY || env.RELAY_SESSION)) return { allowed: true };
  if (checkoutRole(repo) !== "operator") return { allowed: true };
  const refs = updates.trim().split("\n");
  if (updates.trim() && refs.every(line => /^[0-9a-f]+ [0-9a-f]+ refs\/remotes\/\S+$/.test(line))) return { allowed: true };
  const result = hookGitPolicy(repo);
  if (result.error) return { allowed: false, reason: result.error };
  const { policy } = result;
  if (policy.effective.land === "click") return landingVerdict(policy);
  return { allowed: true };
}

async function main() {
  const [command, phase] = process.argv.slice(2);
  const repo = process.cwd();
  if (command === "hook") {
    const result = referenceVerdict(repo, phase, process.env, readFileSync(0, "utf8"));
    if (!result.allowed) { console.error(result.reason); process.exitCode = 1; }
  } else if (command === "refresh-hook") {
    const project = phase;
    const policy = await readGitPolicy({ hub: resolveHub(project), project, identity: ownerIdentity(), strict: true });
    console.log(JSON.stringify(policy));
  } else if (command === "refresh") {
    const project = resolveProject(repo);
    const policy = await readGitPolicy({ hub: resolveHub(project), project, identity: ownerIdentity() });
    refreshLocalGitPolicy(project, policy, repo);
    console.log(JSON.stringify(policy));
  } else throw new Error("usage: node lib/git-guard.mjs refresh");
}
if (isMain(import.meta.url)) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
