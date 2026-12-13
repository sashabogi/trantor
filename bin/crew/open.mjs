import { checkAgentCliLaunch } from "../../lib/agent-cli-compatibility.mjs";
import { offerRestore } from "./restore.mjs";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { spawn, execSync, execFileSync } from "node:child_process";
import { call, parseJsonOutput } from "./core.mjs";
import { createWorkspace, herdrCall, paneAlive, reportAgent, splitPane, workspaceList, workspacePane } from "./herdr.mjs";
import { dropState, readRows, recordState } from "./state.mjs";
import { resolveOrchestratorDir } from "./worktrees.mjs";
import { herdrBin } from "../herdr-agent.mjs";
import { ensureHerdrSigned, HERDR_SIGN_IDENTIFIER } from "../../lib/herdr-signing.mjs";
import { readConfig } from "../../lib/project.mjs";

const STRIP = [
  "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_EXECPATH", "CLAUDE_PID",
];

function usage() {
  console.log("usage: trantor open [<project>] [--permissions ask]\n  host THIS project's orchestrator session as a herdr pane in workspace trantor:<project>\n  (creating the workspace if needed) and print its TARGET on stdout. A second open REATTACHES:\n  it prints the existing target and exits 0 without spawning a second orchestrator.");
}

function parseArgs(args) {
  let project = "";
  let permissions = "";
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--permissions") {
      permissions = args[++index] || "";
      if (permissions !== "ask") throw new Error("trantor open: --permissions accepts only ask");
      continue;
    }
    if (arg.startsWith("--")) throw new Error(`trantor open: unknown flag '${arg}'`);
    project = arg;
  }
  return { project, permissions };
}

function sessionFile(ctx) {
  return join(ctx.home, ".agent-bus", "orch-sessions.txt");
}

function sessionId(ctx) {
  const file = sessionFile(ctx);
  if (existsSync(file)) {
    const row = readFileSync(file, "utf8").split("\n").map(line => line.split("\t")).find(([project, id]) => project === ctx.project && id);
    if (row) return row[1];
  }
  const id = randomUUID();
  if (!ctx.dry) writeFileSync(file, `${existsSync(file) ? readFileSync(file, "utf8") : ""}${ctx.project}\t${id}\n`);
  return id;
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
function harnessFlag(ctx) {
  if (ctx.permissions === "ask") return " --permission-mode default";
  const result = call(process.execPath, [join(ctx.root, "bin/autonomy.mjs"), "get", "harness", "--project", ctx.project], { env: ctx.env });
  return result.stdout === "bypass" ? " --dangerously-skip-permissions" : " --permission-mode default";
}

function transcript(ctx, id) {
  const slug = ctx.dir.replace(/[/.]/g, "-");
  return join(ctx.home, ".claude", "projects", slug, `${id}.jsonl`);
}

// #15474: Code Mode trial, opted in per project by config.json codeModeProjects. Set after the
// STRIP unsets so it survives them; the resume argv needs it too, or Claude Code refuses the resume.
export function codeModeEnv(ctx) {
  const list = (ctx.config ?? readConfig(ctx.env || process.env)).codeModeProjects;
  return Array.isArray(list) && list.includes(ctx.project) ? ["CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1"] : [];
}

export function orchestratorCommand(ctx, id) {
  const env = ["env", ...STRIP.map(name => `-u ${name}`), `TRANTOR_ORCH=${ctx.project}`, ...codeModeEnv(ctx)].join(" ");
  const action = existsSync(transcript(ctx, id)) ? `--resume ${id}` : `--session-id ${id}`;
  return `${env} claude${harnessFlag(ctx)} ${action}`;
}

export function orchestratorResumeArgv(ctx, id) {
  const resumeArgv = ["env", ...STRIP.flatMap(name => ["-u", name]), `TRANTOR_ORCH=${ctx.project}`, ...codeModeEnv(ctx), "claude"];
  // #14563: the reported resume argv must be the SAME command the pane runs, dial included.
  resumeArgv.push(...harnessFlag(ctx).trim().split(" "));
  resumeArgv.push("--resume", id);
  return resumeArgv;
}

function reportOrchestrator(ctx, pane, id) {
  reportAgent(ctx, pane, "claude", { sessionId: id, resumeArgv: orchestratorResumeArgv(ctx, id) });
}

export function paneHasAgent(ctx, pane) {
  const result = herdrCall(ctx, ["pane", "process-info", "--pane", pane]);
  const info = parseJsonOutput(result.stdout)?.result?.process_info;
  if (!result.ok || !info) return false;
  const processes = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
  return processes.some(process => {
    const command = [process.name, process.argv0, process.cmdline, ...(Array.isArray(process.argv) ? process.argv : [])]
      .filter(Boolean)
      .join(" ");
    return /(^|[/\s])claude(?:\.exe)?(?:$|\s)/i.test(command);
  });
}

function tracked(ctx, live) {
  let workspace = "";
  let pane = "";
  for (const row of readRows(ctx).filter(row => row.project === ctx.project)) {
    if (row.kind === "herdrws") {
      if (!ctx.dry && live.proven && !live.ids.has(row.handle)) dropState(ctx, ctx.project, "herdrws", "", row.handle);
      else workspace = row.handle;
    }
    if (row.kind === "orch") pane = row.handle;
  }
  return { workspace, pane };
}

function reattach(ctx, workspace, pane, id) {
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
  if (!paneHasAgent(ctx, pane)) {
    checkAgentCliLaunch(["claude"], ctx);
    const started = herdrCall(ctx, ["pane", "run", pane, orchestratorCommand(ctx, id)]);
    if (!started.ok) throw new Error(`trantor open: could not start the orchestrator in pane ${pane}`);
    reportOrchestrator(ctx, pane, id);
    console.error(`— orchestrator pane was empty: resumed session ${id} in herdr:${workspace || "?"}/${pane} —`);
  } else {
    reportOrchestrator(ctx, pane, id);
    console.error(`— orchestrator already hosted: reattached to herdr:${workspace || "?"}/${pane} —`);
  }
  console.log(`herdr:${workspace || "?"}/${pane}`);
  return true;
}

function chooseWorkspace(ctx, live, existing) {
  if (existing) return { workspace: existing, pane: "", fresh: false };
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
  herdrCall(ctx, ["pane", "rename", pane, `orchestrator · ${ctx.project}`]);
  herdrCall(ctx, ["pane", "run", pane, orchestratorCommand(ctx, id)]);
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
    if (/^\/?graft\/?$/m.test(cur)) return file;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, cur + (cur && !cur.endsWith("\n") ? "\n" : "") + "graft/\n");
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

export async function openOrchestrator(ctx, args) {
  let parsed;
  try { parsed = parseArgs(args); }
  catch (error) { console.error(error.message); usage(); return 1; }
  if (parsed.help) { usage(); return 0; }
  try {
    Object.assign(ctx, resolveOrchestratorDir(ctx, parsed.project), { permissions: parsed.permissions });
    if (!ctx.dry) maybeBuildGraft(ctx.dir);
    if (!ctx.have.herdr) throw new Error("trantor open needs herdr (the pane host) — install: curl -fsSL https://herdr.dev/install.sh | sh");
    ensureHerdrSignedForOpen({ dry: ctx.dry });
    let id = sessionId(ctx);
    const stale = supersededHandoff(ctx, id);
    if (stale) {
      const at = secs => new Date(secs * 1000).toISOString();
      console.error(`— handoff ${stale.file} was superseded by later work in session ${id} (handoff ${at(stale.handoffAt)}, transcript ${at(stale.workedAt)}): resuming it, leaving the handoff unclaimed —`);
    }
    if (hasPendingHandoff(ctx, id)) {
      const fresh = takeoverSessionId(ctx, id);
      console.error(`— recorded session ${id} handed off: starting fresh as ${fresh} to claim it —`);
      id = fresh;
    }
    const live = ctx.dry ? { proven: false, ids: new Set(), names: new Set(), items: [] } : workspaceList(ctx);
    const prior = tracked(ctx, live);
    if (reattach(ctx, prior.workspace, prior.pane, id)) { await offerRestore(ctx); return 0; }
    checkAgentCliLaunch(["claude"], ctx);
    const chosen = chooseWorkspace(ctx, live, prior.workspace);
    // #7285: ONE herdrws row per project — re-record exactly like the orch row below, never append.
    // The appended duplicate made the next `up` close the "stale" copy of the live workspace.
    dropState(ctx, ctx.project, "herdrws");
    recordState(ctx, ctx.project, "herdrws", "__ws__", chosen.workspace);
    const pane = hostPane(ctx, chosen, id);
    dropState(ctx, ctx.project, "orch");
    recordState(ctx, ctx.project, "orch", "__orch__", pane);
    await offerRestore(ctx);
    console.log(`herdr:${chosen.workspace}/${pane}`);
    console.error(`— orchestrator pane hosted: herdr:${chosen.workspace}/${pane} (claude in ${ctx.dir}). 'trantor down' spares it. —`);
    return 0;
  } catch (error) {
    console.error(error.message);
    return 1;
  }
}
