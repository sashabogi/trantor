import { isOpenCodeAgent } from "../../lib/orchestrator-opencode.mjs";
import { checkAgentCliLaunch } from "../../lib/agent-cli-compatibility.mjs";
import { offerRestore } from "./restore.mjs";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { spawn, execSync, execFileSync } from "node:child_process";
import { call, formatCommand, parseJsonOutput, shellQuote } from "./core.mjs";
import { createWorkspace, herdrCall, paneAlive, reportOrchestratorSession, splitPane, workspaceGone, workspaceList, workspacePane } from "./herdr.mjs";
import { dropState, readRows, replaceState } from "./state.mjs";
import { resolveOrchestratorDir } from "./worktrees.mjs";
import { herdrBin } from "../herdr-agent.mjs";
import { ensureHerdrSigned, HERDR_SIGN_IDENTIFIER } from "../../lib/herdr-signing.mjs";
import { readConfig, resolveHubInfo } from "../../lib/project.mjs";
import { hostingPane, hostsSession, provenProcess } from "../../lib/helper-host.mjs";
import { forgetCommand, launchAge, launchArrived, noteLaunch, withOpenLock } from "../../lib/open-lock.mjs";
import { leadingPane } from "./living.mjs";
import { namedLeader, onlyItsShell } from "../../lib/leader.mjs";
import { describeSession, folderSessions } from "../../lib/outside-sessions.mjs";
import { typedCommand, unreadCommand } from "../../lib/typed-command.mjs";
import { orchestratorAdapter, orchestratorIdentityEnv, orchestratorReadiness, orchestratorSessionsPath, processHasOrchestrator,
  readOrchestratorSession, resolveOrchestratorChoice, writeOrchestratorSession } from "../../lib/orchestrator-agents.mjs";

const STRIP = [
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH", "CLAUDE_PID", "TRANTOR_SEAT", "RELAY_AGENT", "CODEX_THREAD_ID", "KIMI_SESSION_ID", "KIMI_CODE_SESSION_ID", "TRANTOR_ORCH_BINDING",
];

function usage() {
  console.log("usage: trantor open [<project>] [--permissions ask] [--agent <configured-agent>] [--model <id>]\n  host THIS project's orchestrator session as a herdr pane in workspace trantor:<project>\n  (creating the workspace if needed) and print its TARGET on stdout. A second open REATTACHES:\n  it prints the existing target and exits 0 without spawning a second orchestrator.");
}

function parseArgs(args) {
  let project = "";
  let permissions = "";
  let agent;
  let model;
  let check = false;
  let kickoffFile = "";
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    // For takeover: would this open be refused? Nothing is started or written.
    if (arg === "--check") { check = true; continue; }
    // For `trantor new --start`: the first prompt of the session this open starts.
    if (arg === "--kickoff") {
      kickoffFile = args[++index] || "";
      if (!kickoffFile) throw new Error("trantor open: --kickoff requires a file");
      continue;
    }
    if (arg === "--permissions") {
      permissions = args[++index] || "";
      if (permissions !== "ask") throw new Error("trantor open: --permissions accepts only ask");
      continue;
    }
    if (arg === "--agent" || arg === "--model") {
      const value = args[++index];
      if (!value || value.startsWith("--")) throw new Error(`trantor open: ${arg} requires a value`);
      if (arg === "--agent") { orchestratorAdapter(value); agent = value; }
      else model = value;
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`trantor open: unknown flag '${arg}'`);
    project = arg;
  }
  return { project, permissions, agent, model, check, kickoffFile };
}

const busOf = ctx => dirname(orchestratorSessionsPath(ctx));

function sessionId(ctx) {
  if (ctx.env.TRANTOR_SWITCH_FRESH === "1") return ctx.agent === "claude" ? randomUUID() : "";
  const previous = readOrchestratorSession(ctx);
  if (previous?.agent === ctx.agent && !hostsSession(previous.id, busOf(ctx))) return previous.id;
  return ctx.agent === "claude" ? randomUUID() : "";
}

// #11641: a handoff is stale once its own session kept working after writing it (auto handoffs fire
// at a context threshold, not at the end). Slack so the write itself, and the hook flushing the
// transcript around it, never read as "later work".
export const HANDOFF_SUPERSEDE_GRACE_SECS = 120;

function unconsumedHandoffs(ctx) {
  const dir = join(ctx.env.AGENT_BUS_DIR || ctx.env.RELAY_DATA_DIR || join(ctx.home, ".agent-bus"), "handoffs");
  if (!existsSync(dir)) return [];
  const prefix = `${ctx.project}-`;
  const out = [];
  for (const file of readdirSync(dir).filter(name => name.startsWith(prefix) && name.endsWith(".json")).sort().reverse()) {
    try { const rec = JSON.parse(readFileSync(join(dir, file), "utf8")); if (!rec.consumed) out.push({ file, rec }); }
    catch {}
  }
  return out;
}

// A person's prompt (origin.kind "human") in a transcript, at or after `afterSecs`, or null. The app's
// own recap kickoff is not one: a resumed-by-mistake session would otherwise vouch for itself.
function humanPromptAfter(transcriptPath, afterSecs) {
  let text;
  try { text = readFileSync(transcriptPath, "utf8"); } catch { return null; }
  for (const line of text.split("\n")) {
    if (!line.includes('"human"')) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e?.type !== "user" || e?.origin?.kind !== "human") continue;
    const at = Date.parse(e.timestamp || "") / 1000;
    if (!(at >= afterSecs)) continue;
    const c = e.message?.content;
    const body = Array.isArray(c) ? c.map(x => x?.text || "").join("") : String(c || "");
    if (body.startsWith("You have just taken over via handoff")) continue;
    return at;
  }
  return null;
}

// The handoff written BY the recorded session `id` that a person kept talking past, or null. Machine
// traffic after the handoff (the dying turn, wake nudges, task notices) never supersedes it: 10-14 the
// mtime check resumed example-project-d's 90%-full session over its own fresh handoff.
export function supersededHandoff(ctx, id) {
  for (const { file, rec } of unconsumedHandoffs(ctx)) {
    if (!id || rec.session_id !== id || !(Number(rec.stamp) > 0)) continue;
    const slug = String(rec.project || ctx.dir || "").replace(/[/.]/g, "-");
    const transcript = rec.transcript_path || join(ctx.home, ".claude", "projects", slug, `${id}.jsonl`);
    const workedAt = humanPromptAfter(transcript, Number(rec.stamp) + HANDOFF_SUPERSEDE_GRACE_SECS);
    if (workedAt !== null) return { file, handoffAt: Number(rec.stamp), workedAt };
  }
  return null;
}

export function hasPendingHandoff(ctx, id) {
  const sup = id ? supersededHandoff(ctx, id) : null;
  return unconsumedHandoffs(ctx).some(({ file }) => !sup || file !== sup.file);
}

export function takeoverSessionId(ctx, id) {
  return hasPendingHandoff(ctx, id) ? randomUUID() : id;
}

// #14563: bare `claude` inherits permissions.defaultMode from ~/.claude/settings.json, so a
// prompt project still ran bypass there — the dial must say its side out loud, both sides.
function harnessMode(ctx) {
  if (ctx.permissions === "ask") return "ask";
  const result = call(process.execPath, [join(ctx.root, "bin/autonomy.mjs"), "get", "harness", "--project", ctx.project], { env: ctx.env });
  return result.stdout === "bypass" ? "bypass" : "ask";
}

// #15474: Code Mode trial, opted in per project by config.json codeModeProjects. Set after the
// STRIP unsets so it survives them; the resume argv needs it too, or Claude Code refuses the resume.
export function codeModeEnv(ctx) {
  const list = (ctx.config ?? readConfig(ctx.env || process.env)).codeModeProjects;
  return Array.isArray(list) && list.includes(ctx.project) ? ["CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1"] : [];
}

function launchParts(ctx, id) {
  const adapter = orchestratorAdapter(ctx.agent);
  const relayEnv = orchestratorIdentityEnv(ctx);
  const env = ["env", ...STRIP.flatMap(name => ["-u", name]),
    ...Object.entries(relayEnv).map(([key, value]) => `${key}=${value}`),
    ...(adapter.agent === "claude" ? codeModeEnv(ctx) : [])];
  const options = { id, dir: ctx.dir, model: ctx.model, permissions: harnessMode(ctx), relayEnv };
  return { adapter, env, options };
}

// A predecessor killed mid-TUI (Codex on SIGTERM) leaves the pane on the alternate screen with mouse
// tracking on: the next agent draws there and the pane loses all scrollback (#17435). Leave alt screen,
// mouse modes and bracketed paste, show the cursor, before every launch.
export const TERMINAL_RESET = String.raw`printf '\033[?1049l\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[?2004l\033[?25h';`;

export function orchestratorCommand(ctx, id) {
  const { adapter, env, options } = launchParts(ctx, id);
  const transcript = adapter.transcript(ctx, id);
  const resume = !!transcript && existsSync(transcript);
  let argv = resume ? adapter.resume(options) : adapter.launch(options);
  if (!resume && ctx.kickoff) argv = [...argv, ctx.kickoff];
  if ((adapter.agent === "codex" && !resume) || isOpenCodeAgent(adapter.agent) || adapter.agent === "kimi") {
    const recorder = { home: ctx.home, dir: ctx.dir, project: ctx.project, agent: ctx.agent, model: ctx.model, permissions: options.permissions, id: resume ? id : "",
      resumeArgv: orchestratorResumeArgv(ctx, "%SESSION%") };
    argv = [process.execPath, join(ctx.root, "lib/orchestrator-agents.mjs"), JSON.stringify(recorder), ...argv];
  }
  const prefix = env.map(arg => {
    const at = arg.indexOf("=");
    return at > 0 ? `${arg.slice(0, at)}=${shellQuote(arg.slice(at + 1))}` : shellQuote(arg);
  }).join(" ");
  return `${TERMINAL_RESET} ${prefix} ${formatCommand(argv[0], argv.slice(1))}`;
}

export function orchestratorResumeArgv(ctx, id) {
  const { adapter, env, options } = launchParts(ctx, id);
  if (!id) return [];
  if (isOpenCodeAgent(adapter.agent) || adapter.agent === "kimi") {
    const recorder = { home: ctx.home, dir: ctx.dir, project: ctx.project, agent: ctx.agent, model: ctx.model, permissions: options.permissions, id };
    return [...env, process.execPath, join(ctx.root, "lib/orchestrator-agents.mjs"), JSON.stringify(recorder), ...adapter.resume(options)];
  }
  return [...env, ...adapter.resume(options)];
}

function reportOrchestrator(ctx, pane, id) {
  reportOrchestratorSession(ctx, pane, isOpenCodeAgent(ctx.agent) ? "opencode" : ctx.agent || "claude", { sessionId: id, resumeArgv: orchestratorResumeArgv(ctx, id) });
}

function paneAgent(ctx, pane) {
  const result = herdrCall(ctx, ["pane", "process-info", "--pane", pane]);
  if (!result.ok) return "";
  const info = parseJsonOutput(result.stdout)?.result?.process_info;
  const native = ["claude", "codex", "kimi"].find(agent => processHasOrchestrator(info, agent));
  if (native) return native;
  if (processHasOrchestrator(info, "deepseek")) {
    const recorded = readOrchestratorSession(ctx);
    return isOpenCodeAgent(recorded?.agent) ? recorded.agent : "opencode";
  }
  return "";
}

export function paneHasAgent(ctx, pane) {
  return !!paneAgent(ctx, pane);
}

async function checkLaunch(ctx) {
  checkAgentCliLaunch([ctx.agent], ctx);
  if (ctx.dry || ctx.agent === "claude") return;
  const ready = await orchestratorReadiness(ctx.agent, ctx);
  if (ready !== "ready") throw new Error(`trantor open: ${ctx.agent}: ${ready}`);
}

function recordSession(ctx, id) {
  const previous = readOrchestratorSession(ctx);
  // Claude's startup hook owns handoff adoption; leave its old id until the claim succeeds.
  if (ctx.agent === "claude" && previous?.agent === "claude") return;
  if ((isOpenCodeAgent(ctx.agent) || ctx.agent === "kimi") && !id) return;
  if (ctx.agent === "codex" && !id && previous?.agent === "codex" && previous.id) return;
  writeOrchestratorSession(ctx, { id, agent: ctx.agent,
    transcriptPath: orchestratorAdapter(ctx.agent).transcript(ctx, id) });
}

function tracked(ctx, live) {
  let workspace = "";
  let pane = "";
  for (const row of readRows(ctx).filter(row => row.project === ctx.project)) {
    if (row.kind === "herdrws") {
      if (!ctx.dry && live.proven && !live.ids.has(row.handle)) dropState(ctx, ctx.project, "herdrws", "", row.handle);
      else workspace = row.handle;
    }
    // #17989: a session that only hosts helpers is no orchestrator; the next one opens beside it.
    if (row.kind === "orch" && !hostingPane(row.handle, busOf(ctx))) pane = row.handle;
  }
  return { workspace, pane };
}

// herdr can give a pane another id, and a row can be lost. The living leader is looked for before another one starts.
function findLeader(ctx, pane) {
  if (ctx.dry || (pane && paneAgent(ctx, pane))) return pane;
  const found = leadingPane(ctx), leader = !found && namedLeader(ctx.project, busOf(ctx));
  if (leader) throw new Error(`trantor open: the orchestrator of ${ctx.project} still runs as process ${leader.pid}, but herdr shows no pane with it. Nothing was started. ${provenProcess(leader) ? "End that process, or bring its pane back" : "Look for its pane"}, then try again.`);
  if (!found || found === pane) return pane;
  replaceState(ctx, ctx.project, "orch", "__orch__", found);
  console.error(`— the running orchestrator is in pane ${found} now: its row is written again —`);
  return found;
}

// #18151: never a second session beside one that runs in this folder outside Trantor's panes.
function refuseBeside(ctx) {
  if (ctx.dry) return;
  const [one] = folderSessions(ctx.dir, ctx.project, { statePath: ctx.statePath, bus: busOf(ctx), env: ctx.env }).outside;
  if (!one) return;
  const way = one.agent === "claude" ? `Bring that conversation in with \`trantor takeover ${ctx.project}\`, or end it first.` : "End it first.";
  throw new Error(`trantor open: ${describeSession(one)} already runs in this folder outside Trantor. Nothing was started. ${way}`);
}

// The heading keeps the text from being read as an option or a subcommand.
function kickoffPrompt(agent, file) {
  if (agent !== "claude") throw new Error(`trantor open: --kickoff is for claude, and this project uses ${agent}`);
  return `Kickoff for this new project:\n\n${readFileSync(file, "utf8").trim()}`;
}

// A launch typed a moment ago shows nothing while the pane's shell still loads. Typing it again would start two.
async function launchShows(ctx, pane) {
  const typed = launchAge(ctx.project, busOf(ctx), pane);
  if (typed === null || typed > LAUNCH_FORGOTTEN_MS) return false;
  const began = Date.now(), limit = Number(ctx.env.TRANTOR_OPEN_LAUNCH_MS) || 60_000, look = Number(ctx.env.TRANTOR_OPEN_LOOK_MS) || 15_000;
  console.error(`— the orchestrator was started in ${pane} ${Math.round(typed / 1000)} s ago and does not show yet: waiting for it —`);
  // After a sleep of the Mac the launch is old but its shell has not moved on, so it also gets a look of its own.
  let ended = 0;
  while (typed + Date.now() - began < limit || Date.now() - began < look) {
    if (paneAgent(ctx, pane)) return true;
    // The shell has read the launch and yet nothing runs in front of it: the agent has ended, by Ctrl+C for one.
    const idle = !unreadCommand(launchName(ctx), busOf(ctx)) && onlyItsShell(parseJsonOutput(herdrCall(ctx, ["pane", "process-info", "--pane", pane]).stdout)?.result?.process_info);
    ended = idle ? ended || Date.now() : 0;
    if (ended && Date.now() - ended >= Math.min(look, LAUNCH_SETTLED_MS)) return false;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  return !!paneAgent(ctx, pane);
}
const LAUNCH_FORGOTTEN_MS = 10 * 60_000, LAUNCH_SETTLED_MS = 5_000;
const launchName = ctx => `open ${ctx.project}`;

function typeLaunch(ctx, pane, id) {
  noteLaunch(ctx.project, busOf(ctx), pane);
  const command = `${orchestratorCommand(ctx, id)}\n${forgetCommand(ctx.project, busOf(ctx), pane)}`;
  return herdrCall(ctx, ["pane", "run", pane, typedCommand(launchName(ctx), busOf(ctx), command)]);
}

async function reattach(ctx, workspace, pane, id) {
  if (!pane) return false;
  if (ctx.dry) { console.log(`herdr:${workspace || "%DRYWS"}/${pane}`); return true; }
  // Two probes, because herdr answers them from different places: a pane a restart left in the
  // layout without a terminal still answers rename, and only process-info says it cannot host
  // anything. Either way the row is dead and the open path hosts a fresh pane.
  if (!paneAlive(ctx, pane)) {
    dropState(ctx, ctx.project, "orch");
    console.error(`— tracked orchestrator pane ${pane} has no terminal behind it (herdr restarted without it): hosting a fresh pane —`);
    return false;
  }
  const renamed = herdrCall(ctx, ["pane", "rename", pane, `orchestrator · ${ctx.project}`]);
  if (!renamed.ok) { dropState(ctx, ctx.project, "orch"); return false; }
  if (!paneAgent(ctx, pane)) {
    await checkLaunch(ctx);
    await launchShows(ctx, pane);
  }
  const active = paneAgent(ctx, pane);
  if (active && ctx.explicitAgent && active !== ctx.agent) {
    throw new Error(`trantor open: ${active} is still running in ${pane}; finish its turn and retire it before opening ${ctx.agent}`);
  }
  if (!active) {
    refuseBeside(ctx);
    id = freshForHandoff(ctx, id);
    const started = typeLaunch(ctx, pane, id);
    if (!started.ok) throw new Error(`trantor open: could not start the orchestrator in pane ${pane}`);
    recordSession(ctx, id);
    reportOrchestrator(ctx, pane, id);
    console.error(`— orchestrator pane was empty: started ${ctx.agent}${id ? ` session ${id}` : ""} in herdr:${workspace || "?"}/${pane} —`);
  } else {
    if (ctx.kickoff) throw new Error("trantor open: an orchestrator already runs for this project, so the kickoff was not delivered");
    launchArrived(ctx.project, busOf(ctx));
    if (ctx.agent !== active) ctx.model = "";
    ctx.agent = active;
    const recorded = readOrchestratorSession(ctx);
    id = recorded?.agent === active ? recorded.id : "";
    reportOrchestrator(ctx, pane, id);
    if (ctx.agent === "claude" && hasPendingHandoff(ctx, id)) {
      console.error("— a handoff is waiting; the current session is still running. Run /trantor:handoff in it to take over after its turn —");
    }
    console.error(`— orchestrator already hosted: reattached to herdr:${workspace || "?"}/${pane} —`);
  }
  console.log(`herdr:${workspace || "?"}/${pane}`);
  return true;
}

function chooseWorkspace(ctx, live, existing) {
  if (existing && !workspaceGone(live, existing)) return { workspace: existing, pane: "", fresh: false };
  if (ctx.dry) {
    console.error(`[dry] herdr: workspace create (cwd ${ctx.dir}) --label 'trantor:${ctx.project}'`);
    return { workspace: "%DRYWS", pane: "", fresh: false };
  }
  const found = live.items.find(item => [item.label, item.name, item.custom_title].includes(`trantor:${ctx.project}`));
  if (found) {
    const workspace = found.workspace_id || found.id || "";
    console.error(`— adopting existing crew workspace for ${ctx.project} (${workspace}) —`);
    return { workspace, pane: "", fresh: false };
  }
  const created = createWorkspace(ctx, ctx.dir, `trantor:${ctx.project}`);
  if (!created.workspace) throw new Error("trantor open: herdr workspace create failed");
  return { workspace: created.workspace, pane: created.pane, fresh: true };
}

function hostPane(ctx, chosen, id) {
  let pane = chosen.pane;
  if (ctx.dry) {
    pane = "%DRYORCH";
    if (!chosen.fresh) console.error(`[dry] herdr: pane split %DRYHOST(${chosen.workspace}) --direction right --cwd ${ctx.dir}`);
    console.error(`[dry] herdr: pane rename ${pane} 'orchestrator · ${ctx.project}' + run '${orchestratorCommand(ctx, id)}'`);
    return pane;
  }
  if (!chosen.fresh) {
    const host = workspacePane(ctx, chosen.workspace, ctx.dir);
    if (!host) throw new Error(`trantor open: workspace ${chosen.workspace} has no live pane to host the orchestrator`);
    pane = splitPane(ctx, host, "right", ctx.dir);
  }
  if (!pane) throw new Error("trantor open: could not create the orchestrator pane");
  // Before the agent starts: an open cut off from here on is found by the next one (#16846).
  replaceState(ctx, ctx.project, "orch", "__orch__", pane);
  herdrCall(ctx, ["pane", "rename", pane, `orchestrator · ${ctx.project}`]);
  const started = typeLaunch(ctx, pane, id);
  if (!started.ok) throw new Error(`trantor open: could not start the orchestrator in pane ${pane}`);
  recordSession(ctx, id);
  reportOrchestrator(ctx, pane, id);
  return pane;
}

// #6888: index the project once for the desktop's direct graft CLI reads. Non-blocking — the pane
// opens now, the ~7s build lands in the background; a no-op if graft isn't installed or the index
// already exists. Keeps the 20MB index out of the project's git.
// Hide graft/ through .git/info/exclude, never the user's tracked .gitignore (#14322). Returns the file written, "" when not a git checkout.
export function excludeGraftLocally(dir) {
  try {
    const out = execFileSync("git", ["-C", dir, "rev-parse", "--git-path", "info/exclude"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    if (!out) return "";
    const file = isAbsolute(out) ? out : join(dir, out);
    const cur = existsSync(file) ? readFileSync(file, "utf8") : "";
    const missing = ["graft/", ".ignore"].filter(entry => !cur.split(/\r?\n/).some(line => line.replace(/^\//, "") === entry));
    if (!missing.length) return file;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + missing.join("\n") + "\n");
    return file;
  } catch { return ""; }
}

export function maybeBuildGraft(dir) {
  if (!dir) return;
  try { execSync("command -v graft", { stdio: "ignore", shell: "/bin/sh" }); } catch { return; }
  try {
    if (existsSync(join(dir, "graft", ".graph"))) return;
    excludeGraftLocally(dir);
    // The build is backgrounded, so its exit code cannot gate the pane, but a failure has to land
    // SOMEWHERE: under stdio:"ignore" a graft without native parsers (see deploy/setup.sh) failed in
    // silence while the line below still claimed an index was being built.

    // The log goes to the OS temp dir rather than the project: nothing to gitignore, nothing to clean
    // up, and no exit handler — after unref() the parent usually dies first, so an on-exit cleanup
    // would be a promise we cannot keep. It is simply overwritten by the next open of this project.
    const log = join(tmpdir(), `trantor-graft-build-${basename(dir)}.log`);
    let fd = "ignore";
    try { fd = openSync(log, "w"); } catch {}
    const child = spawn("graft", ["build", dir], { cwd: dir, stdio: ["ignore", fd, fd], detached: true });
    child.on("error", () => {});   // ENOENT/EACCES: the log and the absent index are the evidence
    child.unref();
    console.error(`— indexing this project for the desktop's graft CLI in the background (failures land in ${log}) —`);
  } catch {}
}

// #14579: herdr updates itself outside Trantor (herdr.dev), so every open re-checks the binary's
// code identity before it hosts a pane — the orchestrator session will need Screen Recording under
// it. One cheap codesign read, a re-sign ONLY when the binary is ad-hoc, and a failure NEVER blocks
// the open: it costs one warning line. Dry runs and non-mac hosts touch nothing.
export function ensureHerdrSignedForOpen({ dry = false, platform = process.platform, bin = herdrBin(), ensure = ensureHerdrSigned, log = console.error } = {}) {
  if (dry || platform !== "darwin") return { outcome: "skipped" };
  let result;
  try { result = ensure(bin, { onlyAdhoc: true, platform }); }
  catch (error) { result = { outcome: "failed", reason: error?.message || String(error) }; }
  if (result.outcome === "resigned") log(`— herdr re-signed as ${HERDR_SIGN_IDENTIFIER} with ${result.identity} — Screen Recording survives herdr updates —`);
  else if (result.outcome === "failed") log(`warning: herdr is ad-hoc signed and was not re-signed — Screen Recording breaks on the next herdr update — ${result.reason}`);
  return result;
}

export function missingClaudePlugin(home, dir = "") {
  try {
    const enabled = {};
    for (const base of [home, dir].filter(Boolean)) {
      try { Object.assign(enabled, JSON.parse(readFileSync(join(base, ".claude", "settings.json"), "utf8")).enabledPlugins || {}); } catch {}
    }
    const installed = JSON.parse(readFileSync(join(home, ".claude", "plugins", "installed_plugins.json"), "utf8")).plugins || {};
    for (const [name, active] of Object.entries(enabled)) {
      if (active !== true || !/^(trantor|agent-bus)@/.test(name)) continue;
      if ((installed[name] || []).some(entry => entry.installPath && existsSync(join(entry.installPath, ".claude-plugin", "plugin.json")))) return "";
    }
  } catch {}
  return "Claude's Trantor plugin is missing or disabled. Before using this session, run:\n  claude plugin marketplace add sashabogi/trantor\n  claude plugin install trantor";
}

export async function openOrchestrator(ctx, args) {
  let parsed;
  try { parsed = parseArgs(args); }
  catch (error) { console.error(error.message); usage(); return 1; }
  if (parsed.help) { usage(); return 0; }
  try {
    Object.assign(ctx, resolveOrchestratorDir(ctx, parsed.project), { permissions: parsed.permissions });
    if (ctx.env.TRANTOR_SWITCH_FRESH === "1") parsed.model ||= "";
    Object.assign(ctx, resolveOrchestratorChoice(ctx, parsed), { explicitAgent: !!parsed.agent });
    if (ctx.agent === "claude") { const message = missingClaudePlugin(ctx.home, ctx.dir); if (message) console.error(message); }
    if (parsed.kickoffFile) ctx.kickoff = kickoffPrompt(ctx.agent, parsed.kickoffFile);
    const config = ctx.config ?? readConfig(ctx.env, ctx.home);
    ctx.hub = config.hubs?.[ctx.project] || ctx.env.CREW_HUB || ctx.hub || resolveHubInfo(ctx.project, ctx.env).url;
    if (!ctx.have.herdr) throw new Error("trantor open needs herdr (the pane host) — install: curl -fsSL https://herdr.dev/install.sh | sh");
    if (parsed.check) { await checkLaunch(ctx); return 0; }
    if (!ctx.dry) maybeBuildGraft(ctx.dir);
    ensureHerdrSignedForOpen({ dry: ctx.dry });
    // One open at a time: the next one finds the pane this one made. A question to a person comes after it.
    if (ctx.dry) await openPane(ctx);
    else await withOpenLock(ctx.project, busOf(ctx), () => openPane(ctx));
    await offerRestore(ctx);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}

function freshForHandoff(ctx, id) {
  if (ctx.agent !== "claude" || !hasPendingHandoff(ctx, id)) return id;
  const fresh = takeoverSessionId(ctx, id);
  console.error(`— recorded session ${id} handed off: starting fresh as ${fresh} to claim it —`);
  return fresh;
}

async function openPane(ctx) {
  let id = sessionId(ctx);
  const stale = ctx.agent === "claude" ? supersededHandoff(ctx, id) : null;
  if (stale) {
    const at = secs => new Date(secs * 1000).toISOString();
    console.error(`— handoff ${stale.file} was superseded by later work in session ${id} (handoff ${at(stale.handoffAt)}, transcript ${at(stale.workedAt)}): resuming it, leaving the handoff unclaimed —`);
  }
  const live = ctx.dry ? { proven: false, ids: new Set(), names: new Set(), items: [] } : workspaceList(ctx);
  const prior = tracked(ctx, live);
  if (await reattach(ctx, prior.workspace, findLeader(ctx, prior.pane), id)) return;
  refuseBeside(ctx);
  await checkLaunch(ctx);
  const chosen = chooseWorkspace(ctx, live, prior.workspace);
  // #7285: ONE herdrws row per project — re-record exactly like the orch row below, never append.
  // The appended duplicate made the next `up` close the "stale" copy of the live workspace.
  replaceState(ctx, ctx.project, "herdrws", "__ws__", chosen.workspace);
  id = freshForHandoff(ctx, id);
  const pane = hostPane(ctx, chosen, id);
  console.log(`herdr:${chosen.workspace}/${pane}`);
  console.error(`— orchestrator pane hosted: herdr:${chosen.workspace}/${pane} (${ctx.agent} in ${ctx.dir}). 'trantor down' spares it. —`);
}
