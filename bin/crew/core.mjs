import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { STATE_FLAGS } from "../../lib/state/flags.mjs";
import { checkoutFor, gitRoot, resolveProjectInfo } from "../../lib/project.mjs";

// the card limits the runner reads (#11559 budget, #11855 context cap), tunable at `trantor up`
// #14847: TRANTOR_LEAN_CONTRACT and TRANTOR_SEAT_TIMEOUTS ride the same way, so `trantor up` carries the A/B arm.
export const RUNNER_LIMIT_FLAGS = ["TRANTOR_CARD_TOKEN_BUDGET", "TRANTOR_CARD_CONTEXT_CAP", "TRANTOR_CARD_CAP_MIN_STEPS", "TRANTOR_CARD_CAP_MAX_HANDOFFS", "TRANTOR_LEAN_CONTRACT", "TRANTOR_SEAT_TIMEOUTS"];

export const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export function commandExists(name, env = process.env) {
  for (const dir of String(env.PATH || "").split(":")) {
    try { accessSync(join(dir, name), constants.X_OK); return true; }
    catch {}
  }
  return false;
}

export function call(command, args = [], options = {}) {
  const spawnOptions = {
    cwd: options.cwd || process.cwd(),
    encoding: "utf8",
    env: options.env || process.env,
    input: options.input,
    stdio: options.stdio || ["ignore", "pipe", "pipe"],
  };
  let result = spawnSync(command, args, spawnOptions);
  if (result.error?.code === "ENOEXEC") result = spawnSync("/bin/sh", [command, ...args], spawnOptions);
  return {
    ok: !result.error && result.status === 0,
    status: result.status ?? 1,
    stdout: String(result.stdout || "").trim(),
    stderr: String(result.stderr || "").trim(),
  };
}

export function shellQuote(value) {
  const text = String(value);
  if (/^[A-Za-z0-9_./:@%+-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

export function formatCommand(command, args = []) {
  return [command, ...args].map(shellQuote).join(" ");
}

export function run(ctx, command, args = [], options = {}) {
  const rendered = options.rendered || formatCommand(command, args);
  if (ctx.dry) {
    console.log(`[dry] ${rendered}`);
    return { ok: true, status: 0, stdout: "", stderr: "" };
  }
  const result = spawnSync(command, args, {
    cwd: options.cwd || ctx.dir,
    encoding: "utf8",
    env: options.env || process.env,
    stdio: options.stdio || "ignore",
  });
  return { ok: !result.error && result.status === 0, status: result.status ?? 1 };
}

function projectFromGit(dir) {
  const result = call("git", ["-C", dir, "rev-parse", "--show-toplevel"]);
  return result.ok && result.stdout ? basename(result.stdout) : basename(dir);
}

function readConfig(home, env) {
  const base = env.AGENT_BUS_DIR || join(home, ".agent-bus");
  try { return JSON.parse(readFileSync(join(base, "config.json"), "utf8")); }
  catch { return {}; }
}

function resolveHub(home, project, env) {
  if (env.CREW_HUB) return env.CREW_HUB;
  const config = readConfig(home, env);
  return config.hubs?.[project] || env.RELAY_URL || config.url || "http://127.0.0.1:4477";
}

function selectMux(env, have) {
  if (env.CREW_MUX === "herdr" && !have.herdr) {
    throw new Error("CREW_MUX=herdr but herdr is not installed — user-local (no sudo): curl -fsSL https://herdr.dev/install.sh | sh — see https://herdr.dev");
  }
  if (env.CREW_MUX) return env.CREW_MUX;
  if (have.herdr) return "herdr";
  if (have.cmux) return "cmux";
  if (have.tmux) return "tmux";
  return "terminal";
}

// PWD keeps a symlinked spelling of the cwd, so prefer it, but only while it still names the cwd.
// A parent that spawns with a different cwd leaves its own PWD behind: the app relaunched from a
// trantor shell ran every `trantor open <other>` as trantor and the handoff refused.
export function workingDir(env = process.env, cwd = process.cwd()) {
  if (!env.PWD) return cwd;
  try {
    return realpathSync(env.PWD) === realpathSync(cwd) ? env.PWD : cwd;
  } catch {
    return cwd;
  }
}

// The #6228 badge identifies the shell's inherited project; a different RELAY_PROJECT
// is a deliberate override. Share the badge precedence with the cross-project guard.
export const projectBadge = env => env.TRANTOR_ORCH || env.TRANTOR_SEAT || "";

// The project's own checkout can have another name (config projectFolders), and a folder that is
// neither marked nor in Git says nothing about a project: the inherited one stays for both.
function folderOutranks(folder, badge, dir, env) {
  if (folder.project === badge || folder.via === "basename") return false;
  const real = path => { try { return realpathSync(path); } catch { return path; } };
  const own = checkoutFor(badge, env);
  return !own || real(gitRoot(dir)) !== real(own);
}

function upProject(dir, env) {
  const folder = resolveProjectInfo(dir, { ...env, RELAY_PROJECT: "" });
  const badge = projectBadge(env);
  // Seats and the remote receiver already carry an assigned identity, independent of cwd.
  const inherited = env.TRANTOR_ORCH && !env.TRANTOR_SEAT && env.RELAY_PROJECT === badge
    && env.TRANTOR_UP_HERE !== "1";
  const byFolder = inherited && folderOutranks(folder, badge, dir, env);
  const project = byFolder ? folder.project : env.RELAY_PROJECT || folder.project;
  // Without a badge RELAY_PROJECT was set for this command, nothing to explain.
  if (!badge || !env.RELAY_PROJECT || folder.project === env.RELAY_PROJECT) return { project, projectNote: "" };
  const why = byFolder ? `this folder's project; the shell brought '${badge}' along`
    : inherited ? `the shell's own; the folder is '${folder.project}'`
    : `RELAY_PROJECT says so; the folder is '${folder.project}', the shell '${badge}'`;
  return { project, projectNote: `[crew] project '${project}': ${why}.` };
}

export function createContext(command, env = process.env) {
  const dir = workingDir(env);
  const home = env.HOME || "";
  const { project, projectNote } = command === "up" ? upProject(dir, env)
    : { project: env.RELAY_PROJECT || projectFromGit(dir) };
  if (command === "up") env = { ...env, RELAY_PROJECT: project };
  const have = {
    herdr: commandExists("herdr", env),
    tmux: commandExists("tmux", env),
    cmux: existsSync("/Applications/cmux.app") || commandExists("cmux", env),
  };
  const ctx = {
    command,
    dir,
    home,
    project,
    projectNote,
    root: ROOT,
    hub: resolveHub(home, project, env),
    statePath: join(home, ".agent-bus", "crew-windows.txt"),
    seatDir: join(home, ".agent-bus", "seats"),
    dry: env.CREW_DRY_RUN === "1",
    have,
    env,
  };
  mkdirSync(dirname(ctx.statePath), { recursive: true });
  ctx.mux = selectMux(env, have);
  return ctx;
}

export function parseJsonOutput(text) {
  const start = String(text).search(/[\[{]/);
  if (start < 0) return null;
  try { return JSON.parse(String(text).slice(start)); }
  catch { return null; }
}

export function appleScript(script) {
  return call("osascript", [], { input: script });
}

export function appleScriptString(value) {
  return String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function gridColumns(size) {
  let columns = 1;
  while (columns * columns < size) columns += 1;
  return columns;
}

// Operator flags the RUNNER itself reads, forwarded from whoever launched the seat. The list lives
// in lib/state/flags.mjs beside the resolver: the launcher env stays the forwarder (the runner boots
// before any file is sourced), and #7159 lets the runner fall back to ~/.agent-bus/.env itself, so a
// flag documented there finally arms the seat that reads it.
const FORWARDED_ENV = [...STATE_FLAGS, ...RUNNER_LIMIT_FLAGS];

export function runnerCommand(ctx, agent, model = "", effort = null, persona = agent) {
  const forwarded = FORWARDED_ENV
    .filter((name) => process.env[name])
    .map((name) => `${name}=${shellQuote(process.env[name])} `)
    .join("");
  // #7777: the launcher resolved the catalog's per-difficulty effort for this seat; the runner
  // reads CREW_EFFORT, applies what the CLI accepts and logs the one-line summary.
  const swapEnv = ctx.swap ? ` CREW_SWAP_STAGE=${shellQuote(ctx.swap.path)} CREW_SWAP_LABEL=${shellQuote(ctx.swap.label)} CREW_SWAP_AGENT=${shellQuote(ctx.swap.agent)} CREW_SWAP_DRIVER=${shellQuote(ctx.swap.driver || "")}` : "";
  const personaEnv = ` CREW_AGENT=${shellQuote(agent)} CREW_PERSONA=${shellQuote(ctx.swap?.persona || persona)}`;
  const effortEnv = effort ? ` CREW_EFFORT=${shellQuote(JSON.stringify(effort))}` : "";
  const runnerId = randomUUID();
  // A canned job (--job) is the runner's first turn; it replaces the --await-contract wait.
  const kickoffEnv = ctx.jobText ? ` CREW_KICKOFF=${shellQuote(ctx.jobText)}` : "";
  const awaitArg = ctx.awaitContract && !ctx.jobText ? " --await-contract" : "";
  const launch = `cd ${shellQuote(ctx.dir)} && ${forwarded}CREW_RUNNER_ID=${runnerId} CREW_MODEL=${shellQuote(model)}${effortEnv}${swapEnv}${personaEnv} RELAY_PROJECT=${shellQuote(ctx.project)} RELAY_URL=${shellQuote(ctx.hub)}${kickoffEnv} node ${shellQuote(join(ROOT, "bin/crew-runner.mjs"))} ${shellQuote(persona)} ${shellQuote(ctx.dir)}${awaitArg}`;
  if (ctx.dry) return launch;
  // The pane shell observes even SIGKILL. A late exit must never unregister a replacement.
  const cleanup = [join(ROOT, "bin/crew/runner-exit.mjs"), ctx.project, ctx.swap?.persona || persona, ctx.hub, runnerId];
  return `${launch} || node ${cleanup.map(shellQuote).join(" ")} "$?"`;
}

export function listPids(pattern) {
  const result = call("pgrep", ["-f", pattern]);
  return result.ok ? result.stdout.split(/\s+/).filter(Boolean) : [];
}
