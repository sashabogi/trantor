import { checkKimiRelay, findKimiSession, kimiSessions, kimiEnvironment } from "./orchestrator-kimi.mjs";
import { readKimiAuth } from "./kimi-auth.mjs";
import { execFile, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { isOpenCodeAgent, openCodeModel, openCodeHasLogin, openCodeEnvironment, openCodeTranscriptPath, openCodeSessions, findOpenCodeSession, appendOpenCodeTranscript } from "./orchestrator-opencode.mjs";
import { asString } from "./decode.mjs";
import { hostId, readOrchSessionRecord, readProjectConfig, resolveHubInfo, writeOrchSession } from "./project.mjs";
import { completeHandoffRecap } from "../hooks/lib/handoff-claims.mjs";
import { herdrSessionArgs } from "./herdr-integration.mjs";

const execute = promisify(execFile);
const canonical = path => { try { return realpathSync(path); } catch { return path; } };
const entries = path => { try { return readdirSync(path, { withFileTypes: true }); } catch { return []; } };
const modelArgv = model => model ? ["--model", model] : [];

function firstRecord(file) {
  let fd;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(32768);
    let text = "", offset = 0;
    while (offset < 1024 * 1024 && !text.includes("\n")) {
      const count = readSync(fd, buffer, 0, buffer.length, offset);
      if (!count) break;
      text += buffer.toString("utf8", 0, count);
      offset += count;
    }
    const record = JSON.parse(text.split("\n")[0]);
    return record.type === "session_meta" ? { ...record.payload, timestamp: record.payload?.timestamp || record.timestamp } : null;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function rolloutFiles(root, depth = 0) {
  return entries(root).flatMap(entry => {
    const path = join(root, entry.name);
    if (entry.isDirectory() && depth < 3) return rolloutFiles(path, depth + 1);
    return entry.isFile() && entry.name.startsWith("rollout-") && entry.name.endsWith(".jsonl") ? [path] : [];
  });
}

export function codexTranscript(ctx, id = "", sinceMs = Infinity, excluded = []) {
  const root = join(ctx.env?.CODEX_HOME || join(ctx.home || homedir(), ".codex"), "sessions");
  const matches = [];
  for (const path of rolloutFiles(root)) {
    if (id && !path.endsWith(`-${id}.jsonl`)) continue;
    if (excluded.includes(path)) continue;
    const meta = firstRecord(path);
    if (!meta || !asString(meta.cwd) || canonical(meta.cwd) !== canonical(ctx.dir)) continue;
    const sessionId = asString(meta.id) || asString(meta.session_id);
    if (!sessionId || (id ? sessionId !== id : !(Date.parse(meta.timestamp) >= sinceMs))) continue;
    matches.push({ id: sessionId, transcriptPath: path });
  }
  // Concurrent sessions in the same checkout are ambiguous; never assign somebody else's thread.
  return matches.length === 1 ? matches[0] : null;
}

const adapters = {
  kimi: {
    agent: "kimi",
    signature: /(^|[/\s])kimi(?:\.exe)?(?:$|\s)/i,
    launch({ model, permissions }) { return ["kimi", ...modelArgv(model), ...(permissions === "bypass" ? ["--auto"] : [])]; },
    resume(options) { return [...this.launch(options), "-S", options.id]; },
    transcript(ctx, id) { return id ? findKimiSession(ctx, { id })?.transcriptPath || "" : ""; },
    async ready(ctx, run) {
      await run("kimi", ["--version"], ctx);
      const auth = readKimiAuth(ctx.home);
      if (!auth.signedIn || (auth.expiresAt && auth.expiresAt <= Date.now())) return false;
      checkKimiRelay(ctx, orchestratorIdentityEnv(ctx));
      return true;
    },
  },
  claude: {
    agent: "claude",
    signature: /(^|[/\s])claude(?:\.exe)?(?:$|\s)/i,
    permissions: mode => mode === "bypass" ? ["--dangerously-skip-permissions"] : ["--permission-mode", "default"],
    launch({ id, model, permissions }) { return ["claude", ...this.permissions(permissions), ...modelArgv(model), "--session-id", id]; },
    resume({ id, model, permissions }) { return ["claude", ...this.permissions(permissions), ...modelArgv(model), "--resume", id]; },
    transcript(ctx, id) { return join(ctx.home, ".claude", "projects", ctx.dir.replace(/[/.]/g, "-"), `${id}.jsonl`); },
    async ready(ctx, run) {
      const result = await run("claude", ["auth", "status", "--json"], ctx);
      return JSON.parse(result).loggedIn === true;
    },
  },
  codex: {
    agent: "codex",
    signature: /(^|[/\s])codex(?:\.exe)?(?:$|\s)/i,
    // Bypass must match Claude's --dangerously-skip-permissions. The workspace-write sandbox blocks
    // network, so every hub call stalled on an approval prompt and the switch hit its deadline (#17435).
    permissions: mode => mode === "bypass" ? ["--dangerously-bypass-approvals-and-sandbox"] : ["--ask-for-approval", "on-request"],
    launch({ model, permissions, relayEnv = {} }) {
      // the startup update picker is a modal: herdr reads it as blocked and the switch never gets a boundary
      return ["codex", ...this.permissions(permissions), ...modelArgv(model), "-c", "check_for_update_on_startup=false", ...codexRelayArgv(relayEnv)];
    },
    resume(options) { return [...this.launch(options), "resume", options.id]; },
    transcript(ctx, id) { return id ? codexTranscript(ctx, id)?.transcriptPath || "" : ""; },
    async ready(ctx, run) { await run("codex", ["login", "status"], ctx); return true; },
  },
};

for (const agent of ["glm", "deepseek"]) {
  adapters[agent] = {
    agent, harness: "opencode", signature: /(^|[/\s])opencode(?:\.exe)?(?:$|\s)/i,
    launch({ model, permissions, dir }) {
      return ["opencode", dir, "--model", openCodeModel(agent, model, {}), ...(permissions === "bypass" ? ["--auto"] : [])];
    },
    resume(options) { return [...this.launch(options), "--session", options.id]; },
    transcript(ctx, id) { return id ? openCodeTranscriptPath(ctx, id) : ""; },
    async ready(ctx, run) {
      await run("opencode", ["--version"], ctx);
      if (!openCodeHasLogin(agent, ctx)) return false;
      openCodeEnvironment(ctx, orchestratorIdentityEnv(ctx));
      return true;
    },
  };
}

export function orchestratorAdapter(agent = "claude") {
  if (!Object.hasOwn(adapters, agent)) throw new Error(`Unsupported orchestrator agent '${agent}'; choose claude, codex, kimi, glm or deepseek`);
  return adapters[agent];
}

export function processHasOrchestrator(info, agent) {
  const processes = Array.isArray(info?.foreground_processes) ? info.foreground_processes : [];
  return processes.some(process => orchestratorAdapter(agent).signature.test(
    [process.name, process.argv0, process.cmdline, ...(Array.isArray(process.argv) ? process.argv : [])].filter(Boolean).join(" ")));
}

export async function orchestratorReadiness(agent, ctx, run = async (cli, args, context) => {
  const result = await execute(cli, args, { cwd: context.dir, env: context.env, timeout: 5000, maxBuffer: 65536 });
  return result.stdout;
}) {
  const adapter = orchestratorAdapter(agent);
  try { return await adapter.ready(ctx, run) ? "ready" : "no provider login"; }
  catch (error) { return error.code === "ENOENT" ? "provider CLI missing" : (isOpenCodeAgent(agent) || agent === "kimi") ? error.message : "no provider login"; }
}

export function orchestratorIdentityEnv(ctx) {
  const env = ctx.env || process.env;
  const machine = ctx.machine || env.RELAY_HOST_ID || hostId();
  const { orchestrationFile: projectFile = "" } = readProjectConfig(ctx.project, env, ctx.home);
  const orchestrationFile = asString(env.TRANTOR_ORCHESTRATION_FILE || projectFile);
  if (orchestrationFile === null || (orchestrationFile && !isAbsolute(orchestrationFile))) {
    throw new Error("Use an absolute orchestrationFile path in project config or TRANTOR_ORCHESTRATION_FILE");
  }
  return {
    RELAY_AGENT: "", TRANTOR_SEAT: "", CLAUDE_PROJECT_DIR: ctx.dir || env.CLAUDE_PROJECT_DIR || process.cwd(),
    RELAY_SESSION: `${machine}:${ctx.project}`, RELAY_PROJECT: ctx.project,
    RELAY_URL: ctx.hub || resolveHubInfo(ctx.project, env).url, TRANTOR_ORCHESTRATION_FILE: orchestrationFile,
    TRANTOR_ORCH: ctx.project,
  };
}

export function codexRelayArgv(env) {
  return Object.entries(env).flatMap(([key, value]) => ["-c", `mcp_servers.relay.env.${key}=${JSON.stringify(value)}`]);
}

const busPath = ctx => ctx.env?.AGENT_BUS_DIR || ctx.env?.RELAY_DATA_DIR || join(ctx.home, ".agent-bus");
export const orchestratorSessionsPath = ctx => join(busPath(ctx), "orch-sessions.txt");

export function readOrchestratorSession(ctx) {
  return readOrchSessionRecord(ctx.project, orchestratorSessionsPath(ctx));
}

function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, text, { mode: 0o600 });
  renameSync(temp, file);
}

export function writeOrchestratorSession(ctx, { id, agent, transcriptPath = "" }) {
  if (ctx.dry) return;
  if (!writeOrchSession(ctx.project, id, "trantor-open", { agent, transcriptPath, file: orchestratorSessionsPath(ctx) })) {
    throw new Error("Could not record the orchestrator session");
  }
}

export function readOrchestratorChoice(ctx) {
  try { return JSON.parse(readFileSync(join(busPath(ctx), "orchestrator-choices.json"), "utf8"))[ctx.project] || { agent: "claude", model: "" }; }
  catch { return { agent: "claude", model: "" }; }
}

export function saveOrchestratorChoice(ctx, { agent, model = "" }) {
  orchestratorAdapter(agent);
  if (ctx.dry) return;
  const file = join(busPath(ctx), "orchestrator-choices.json");
  const choices = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  atomicWrite(file, JSON.stringify({ ...choices, [ctx.project]: { agent, model } }, null, 2) + "\n");
}

export function resolveOrchestratorChoice(ctx, override = {}) {
  const saved = readOrchestratorChoice(ctx);
  const agent = override.agent || saved.agent;
  orchestratorAdapter(agent);
  const model = override.model ?? (agent === saved.agent ? saved.model || "" : "");
  return { agent, model: isOpenCodeAgent(agent) ? openCodeModel(agent, model, ctx) : model };
}

// Codex chooses its own conversation id. Keep the recorder with the foreground process so a
// first prompt arriving after `open` returns can still register the exact resumable thread.
export async function runRecordedCodex(ctx, argv) {
  return runRecordedAgent({ ...ctx, agent: "codex" }, argv);
}

export async function runRecordedOpenCode(ctx, argv) {
  if (!isOpenCodeAgent(ctx.agent)) throw new Error("Expected an OpenCode provider");
  const binding = join(busPath(ctx), "orchestrator-transcripts", `launch-${randomUUID()}.json`);
  const env = openCodeEnvironment(ctx, orchestratorIdentityEnv(ctx));
  env.TRANTOR_ORCH_BINDING = binding;
  const resumeContext = { home: ctx.home, dir: ctx.dir, project: ctx.project, agent: ctx.agent,
    model: ctx.model, permissions: ctx.permissions, id: "%SESSION%" };
  const resumeArgv = ctx.resumeArgv || [process.execPath, fileURLToPath(import.meta.url), JSON.stringify(resumeContext),
    ...orchestratorAdapter(ctx.agent).resume({ ...resumeContext, dir: ctx.dir })];
  return runRecordedAgent({ ...ctx, env, binding, resumeArgv }, argv);
}

export async function runRecordedKimi(ctx, argv) {
  const binding = join(busPath(ctx), "orchestrator-transcripts", `launch-${randomUUID()}.json`);
  const overlay = kimiEnvironment(ctx, orchestratorIdentityEnv(ctx), binding);
  const resumeContext = { home: ctx.home, dir: ctx.dir, project: ctx.project, agent: "kimi",
    model: ctx.model, permissions: ctx.permissions, id: "%SESSION%" };
  const resumeArgv = ctx.resumeArgv || [process.execPath, fileURLToPath(import.meta.url), JSON.stringify(resumeContext),
    ...orchestratorAdapter("kimi").resume(resumeContext)];
  try { return await runRecordedAgent({ ...ctx, agent: "kimi", env: overlay.env, binding, resumeArgv }, argv); }
  finally { rmSync(overlay.directory, { recursive: true, force: true }); }
}

async function runRecordedAgent(ctx, argv) {
  const openCode = isOpenCodeAgent(ctx.agent);
  const root = join(ctx.env?.CODEX_HOME || join(ctx.home, ".codex"), "sessions");
  const kimi = ctx.agent === "kimi";
  const excluded = kimi ? kimiSessions(ctx).map(row => row.id) : openCode ? openCodeSessions(ctx).map(row => row.id) : rolloutFiles(root);
  const since = Date.now();
  const child = spawn(argv[0], argv.slice(1), { cwd: ctx.dir, env: ctx.env, stdio: "inherit" });
  let recorded = null;
  let report = Promise.resolve();
  const record = () => {
    if (recorded) {
      if (openCode) appendOpenCodeTranscript(ctx, recorded);
      completeHandoffRecap({ sessionId: recorded.id, transcriptPath: recorded.transcriptPath });
      return;
    }
    const session = kimi ? findKimiSession(ctx, { id: ctx.id || "", since, excluded }) : openCode
      ? findOpenCodeSession(ctx, { id: ctx.id || "", since, excluded })
      : codexTranscript(ctx, "", since, excluded);
    if (!session) return;
    if (openCode) session.transcriptPath = appendOpenCodeTranscript(ctx, session);
    writeOrchestratorSession(ctx, { ...session, agent: ctx.agent });
    recorded = session;
    if (openCode || kimi) atomicWrite(ctx.binding, JSON.stringify({ id: session.id, agent: ctx.agent, dir: ctx.dir,
      transcriptPath: session.transcriptPath, pid: process.pid }));
    if (ctx.env.HERDR_PANE_ID && ctx.resumeArgv) {
      const args = herdrSessionArgs({ pane: ctx.env.HERDR_PANE_ID, agent: openCode ? "opencode" : ctx.agent,
        sessionId: session.id, resumeArgv: ctx.resumeArgv.map(arg => arg.replaceAll("%SESSION%", session.id)) });
      report = execute("herdr", args, { env: ctx.env, timeout: 5000 }).catch(error => console.error(`orchestrator session report: ${error.message}`));
    }
  };
  let lastError = "";
  const tryRecord = () => {
    try { record(); }
    catch (error) {
      if (error.message !== lastError) console.error(`orchestrator session recorder: ${error.message}`);
      lastError = error.message;
    }
  };
  const timer = setInterval(tryRecord, 1000);
  const forward = signal => child.kill(signal);
  const term = () => forward("SIGTERM"), hup = () => forward("SIGHUP");
  // The terminal delivers Ctrl-C to both processes; Codex owns cancellation at its prompt.
  const interrupt = () => {};
  process.on("SIGTERM", term);
  process.on("SIGHUP", hup);
  process.on("SIGINT", interrupt);
  try {
    return await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => { tryRecord(); resolve(code ?? (signal ? 1 : 0)); });
    });
  } finally {
    clearInterval(timer);
    process.off("SIGTERM", term);
    process.off("SIGHUP", hup);
    process.off("SIGINT", interrupt);
    await report;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [context, ...argv] = process.argv.slice(2);
  const ctx = { ...JSON.parse(context), env: process.env };
  if (argv[0] === "codex") process.exitCode = await runRecordedCodex(ctx, argv);
  else if (argv[0] === "kimi") process.exitCode = await runRecordedKimi(ctx, argv);
  else if (argv[0] === "opencode") process.exitCode = await runRecordedOpenCode(ctx, argv);
  else throw new Error("Expected a recorded provider launch");
}
