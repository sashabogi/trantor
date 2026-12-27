// A machine in a temp folder: one orchestrator session with helpers, a herdr that keeps panes in a file, a short socket path.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync, appendFileSync, existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { ended, eventually } from "./waits.mjs";
import { cleanUpWhenGone } from "./outlive-guard.mjs";

export const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
export const PROJECT = "sample", LEAD = "testbox:sample", OLD = "old-session", NEW = "new-session";

const at = ms => new Date(ms).toISOString();
export const turnEnded = (ms = Date.now()) => ({ type: "system", subtype: "turn_duration", timestamp: at(ms) });
/** What Claude Code leaves instead while helpers still work: only its Stop hooks' summary, and no turn_duration. */
export const letGo = (ms = Date.now(), more = {}) => ({ type: "system", subtype: "stop_hook_summary", hookCount: 7, hookErrors: [], preventedContinuation: false, stopReason: "", timestamp: at(ms), ...more });
export const says = (text, ms = Date.now()) => ({ type: "assistant", uuid: `final-${ms}`, timestamp: at(ms), message: { id: `m-${ms}`, stop_reason: "end_turn", content: [{ type: "text", text }] } });
export const asks = (text, ms = Date.now()) => ({ type: "user", timestamp: at(ms), message: { content: text } });
export const calls = (name, id, input = {}, ms = Date.now()) => ({ type: "assistant", timestamp: at(ms), message: { stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] } });
export const answers = (id, text, ms = Date.now()) => ({ type: "user", timestamp: at(ms), message: { content: [{ type: "tool_result", tool_use_id: id, content: [{ type: "text", text }] }] } });
export const launched = (id, agentId, ms = Date.now()) => answers(id, `Async agent launched successfully.\nagentId: ${agentId}`, ms);
export const notified = (agentId, status = "completed", ms = Date.now()) => asks(`<task-notification>\n<task-id>${agentId}</task-id>\n<status>${status}</status>\n</task-notification>`, ms);
export const lines = rows => rows.map(row => JSON.stringify(row) + "\n").join("");

/** One parent transcript in a folder, and helpers beside it the way Claude Code lays them out. */
export function sessionFiles(folder, sid) {
  const transcript = join(folder, `${sid}.jsonl`), helpers = join(folder, sid, "subagents");
  mkdirSync(helpers, { recursive: true });
  return {
    transcript,
    parent: rows => writeFileSync(transcript, lines(rows)),
    /** id may name a folder below, as the agents of a workflow have one. */
    helper(path, rows, meta = {}) {
      const id = basename(path), folder = join(helpers, dirname(path)), file = join(folder, `agent-${id}.jsonl`);
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, `agent-${id}.meta.json`), JSON.stringify({ agentType: "general-purpose", name: id, description: `Task of ${id}`, toolUseId: `tool-${id}`, spawnDepth: 1, ...meta }));
      writeFileSync(file, lines(rows));
      return { file, add: (...more) => appendFileSync(file, lines(more)), age: ms => utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms)) };
    },
  };
}

const HERDR = `#!/usr/bin/env node
const fs = require("node:fs"), file = process.env.HOME + "/herdr.json", args = process.argv.slice(2);
const state = JSON.parse(fs.readFileSync(file, "utf8"));
fs.appendFileSync(process.env.HOME + "/herdr.log", JSON.stringify(args) + "\\n");
const save = () => { fs.writeFileSync(file + process.pid, JSON.stringify(state)); fs.renameSync(file + process.pid, file); };
const out = result => { console.log(JSON.stringify({ result })); process.exit(0); };
const id = args[2] === "--pane" ? args[3] : args[2], pane = state.panes[id];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const verb = args[0] + " " + args[1];
if (verb === "workspace list") out({ workspaces: [{ workspace_id: "W1", label: "trantor:sample" }] });
if (verb === "workspace close") { for (const key of Object.keys(state.panes)) if (key.startsWith(args[2] + ":")) delete state.panes[key]; save(); out({}); }
if (verb === "pane list") out({ panes: Object.entries(state.panes).map(([pane_id, p]) => ({ pane_id, workspace_id: pane_id.split(":")[0], cwd: p.cwd })) });
if (verb === "pane split") { const next = "W1:p" + (Object.keys(state.panes).length + 1); state.panes[next] = { cwd: process.env.HOME + "/sample", name: "", agent: false }; save(); out({ pane: { pane_id: next } }); }
if (verb === "agent list") out({ agents: Object.entries(state.panes).filter(([, p]) => p.agent && (!p.pid || alive(p.pid))).map(([pane_id, p]) => ({ pane_id, agent: "claude", agent_status: "idle" })) });
if (!pane) { console.log(JSON.stringify({ error: { code: "not_found" } })); process.exit(1); }
if (verb === "pane rename") { pane.name = args[3]; save(); }
// A shell that still loads takes what is typed and shows nothing yet.
if (verb === "pane run" && state.loading) { state.typed = [...(state.typed || []), id]; save(); out({}); }
if (verb === "pane run") {
  const script = /^\. '?([^']+)'?$/.exec(args[3])?.[1];
  if (script) { args[3] = fs.readFileSync(script, "utf8"); fs.rmSync(script); }
  const child = require("node:child_process").spawn("claude", [], { detached: true, stdio: "ignore", env: { ...process.env, FAKE_QUIET: "1" } });
  child.unref();
  Object.assign(pane, { command: args[3], agent: true, pid: child.pid });
  state.started = [...(state.started || []), child.pid];
  save();
}
if (verb === "pane close") { delete state.panes[id]; save(); }
if (verb === "pane process-info") out({ process_info: { shell_pid: 1, foreground_processes: [pane.pid && alive(pane.pid) ? { name: "claude", pid: pane.pid, cmdline: "claude" } : { name: "zsh", pid: 1 }] } });
if (verb === "agent get") { if (!pane.agent || (pane.pid && !alive(pane.pid))) { console.log(JSON.stringify({ error: { code: "agent_not_found" } })); process.exit(1); } out({ agent: { agent_status: pane.status || "idle" } }); }
out({});
`;

// Stands in for a Claude Code process: it leaves when asked and writes down that it was asked.
const CLAUDE = `#!/usr/bin/env node
if (process.argv.includes("--version")) { console.log("2.1.340 (Claude Code)"); process.exit(0); }
process.on("SIGTERM", () => { if (!process.env.FAKE_QUIET) require("node:fs").writeFileSync(process.env.HOME + "/asked-to-leave", "yes"); process.exit(0); });
const owned = () => { try { process.kill(Number(process.env.HH_OWNER), 0); return true; } catch { return false; } };
setInterval(() => { if (!require("node:fs").existsSync(process.env.HOME) || !owned()) process.exit(0); }, 1000);
// Hooks run beneath their Claude: whoever connects names a script, and this process starts it.
require("node:net").createServer({ allowHalfOpen: true }, socket => {
  let asked = "";
  socket.on("data", data => { asked += data; });
  socket.on("end", () => {
    const { args, input, env, cwd } = JSON.parse(asked);
    const child = require("node:child_process").spawn(process.execPath, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const got = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].on("data", data => { got[name] += data; });
    child.on("close", code => socket.end(JSON.stringify({ code, ...got })));
    child.stdin.end(input);
  });
}).listen(process.env.HOME + "/c" + process.pid);
console.log("up");
`;

export async function helperWorld({ hub = "http://127.0.0.1:9", takeoverMs = Number(process.env.TRANTOR_HELPER_TAKEOVER_MS) || 30_000, pollMs = 100 } = {}) {
  // The socket path must stay short, so this home is not under the suite's own.
  const home = realpathSync(mkdtempSync("/tmp/hh-"));
  cleanUpWhenGone({ folder: home });
  const bus = join(home, ".agent-bus"), bin = join(home, "bin"), project = join(home, PROJECT);
  const folder = join(home, ".claude", "projects", project.replace(/[^A-Za-z0-9]/g, "-"));
  for (const path of [join(bus, "handoffs"), bin, project, folder, join(home, ".claude", "sessions"), join(home, ".config", "herdr")]) mkdirSync(path, { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: project });
  for (const [name, body] of [["herdr", HERDR], ["claude", CLAUDE]]) { writeFileSync(join(bin, name), body); chmodSync(join(bin, name), 0o755); }
  const env = drillEnv({ HOME: home, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus, PATH: `${bin}:${process.env.PATH}`, RELAY_HOST_ID: "testbox", RELAY_URL: hub,
    HH_OWNER: String(process.pid), TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_BALANCE_CHECK: "1", TRANTOR_NO_SCROOGE_TITLES: "1", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file",
    TRANTOR_HELPER_POLL_MS: String(pollMs), TRANTOR_HELPER_QUIET_MS: "300", TRANTOR_HELPER_TAKEOVER_MS: String(takeoverMs), TRANTOR_BATON_AGENT_DROP_MS: "2000", TRANTOR_BATON_REOPEN: `"${process.execPath}" "${join(ROOT, "bin/crew.mjs")}" open ${PROJECT}` });
  delete env.CLAUDE_PID;
  const old = sessionFiles(folder, OLD);
  const read = name => { try { return readFileSync(join(home, name), "utf8"); } catch { return ""; } };

  const claude = spawn(join(bin, "claude"), [], { env, cwd: project, stdio: ["ignore", "pipe", "inherit"] });
  await new Promise(resolve => claude.stdout.once("data", resolve));
  writeFileSync(join(home, ".claude", "sessions", `${claude.pid}.json`), JSON.stringify({ pid: claude.pid, sessionId: OLD }));
  writeFileSync(join(home, "herdr.json"), JSON.stringify({ panes: { "W1:p1": { cwd: project, name: "orchestrator · sample", agent: true, pid: claude.pid } } }));
  writeFileSync(join(bus, "crew-windows.txt"), `${PROJECT}\therdrws\t__ws__\tW1\n${PROJECT}\torch\t__orch__\tW1:p1\n`);
  writeFileSync(join(bus, "orch-sessions.txt"), `${PROJECT}\t${OLD}\tclaude\t${old.transcript}\n`);

  const prompts = [];
  const server = createServer(socket => socket.on("data", data => {
    prompts.push(JSON.parse(String(data)).params);
    socket.end(JSON.stringify({ result: { type: "agent_prompted" } }) + "\n");
  }));
  await new Promise(resolve => server.listen(join(home, ".config", "herdr", "herdr.sock"), resolve));

  const beneath = (pid, args, input, extra) => new Promise((resolve, reject) => {
    let answer = "";
    const socket = createConnection({ path: join(home, `c${pid}`), allowHalfOpen: true }, () => socket.end(JSON.stringify({ args, input, env: { ...env, ...extra }, cwd: project })));
    socket.on("data", data => { answer += data; });
    socket.on("end", () => resolve(JSON.parse(answer)));
    socket.on("error", reject);
  });
  const lives = pid => { try { process.kill(Number(pid), 0); return existsSync(join(home, `c${pid}`)); } catch { return false; } };
  const run = (script, args, { input = "", extra = {} } = {}) => new Promise(resolve => {
    const child = spawn(process.execPath, [join(ROOT, script), ...args], { cwd: project, env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    child.once("close", code => resolve({ code, stdout, stderr }));
    child.stdin.end(input);
  });
  const stamp = Math.floor(Date.now() / 1000);
  const handoff = join(bus, "handoffs", `${PROJECT}-${stamp}.json`);
  writeFileSync(handoff, JSON.stringify({ id: `${PROJECT}-${stamp}`, stamp, projectName: PROJECT, project, machine: "testbox", session_id: OLD, transcript_path: old.transcript, agent: "claude", trigger: "manual-baton", mode: "attended", summary: "TASK: go on", consumed: false, states: [] }));

  const herdrState = () => JSON.parse(read("herdr.json"));
  const orchPane = () => read(".agent-bus/crew-windows.txt").split("\n").find(line => line.includes("\torch\t"))?.split("\t")[3];
  // Every hook runs inside one Claude process. NEW lives in the one started last, any other new name in the leading pane's.
  const processOf = sid => (sid === OLD ? claude.pid : sid === NEW ? herdrState().started?.at(-1) : herdrState().panes[orchPane()]?.pid) || 1;

  const orchestrator = { TRANTOR_ORCH: PROJECT, RELAY_PROJECT: PROJECT, RELAY_SESSION: LEAD, CLAUDE_PROJECT_DIR: project };
  return {
    home, bus, project, env, folder, old, claude, handoff, prompts, run, read, orchestrator,
    processOf, orchPane,
    herdr: () => herdrState().panes,
    herdrState,
    changeHerdr(change) { const state = herdrState(); change(state); writeFileSync(join(home, "herdr.json"), JSON.stringify(state)); },
    leads: () => read(".agent-bus/orch-sessions.txt").split("\n").find(line => line.startsWith(PROJECT))?.split("\t")[1],
    log: () => read(`.agent-bus/logs/baton-pane-${PROJECT}.log`) + read(".agent-bus/logs/helper-watch.log"),
    running: () => claude.exitCode === null && claude.signalCode === null,
    baton: (args = [], options = {}) => run("bin/baton-pane.mjs", ["--project", project, "--handoff", handoff, ...args], options),
    hook(name, sid, input = {}, extra = {}) {
      const transcript = join(folder, `${sid}.jsonl`);
      if (name === "sessionstart" && !existsSync(transcript)) writeFileSync(transcript, lines([turnEnded()]));
      const said = JSON.stringify({ session_id: sid, cwd: project, transcript_path: transcript, ...input });
      const values = { ...orchestrator, CLAUDE_PID: String(processOf(sid)), ...extra };
      if (extra.beneath || lives(values.CLAUDE_PID)) return beneath(extra.beneath || values.CLAUDE_PID, [join(ROOT, `hooks/${name}.mjs`)], said, values);
      return run(`hooks/${name}.mjs`, [], { input: said, extra: values });
    },
    async close() {
      const markers = join(bus, "helper-hosts");
      const watchers = (existsSync(markers) ? readdirSync(markers) : []).filter(name => name.endsWith(".json")).map(name => JSON.parse(readFileSync(join(markers, name), "utf8")).watcher?.pid);
      for (const pid of [...watchers, ...(herdrState().started || [])].filter(pid => pid && pid !== process.pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* it is done */ } }
      claude.kill("SIGKILL");
      await ended(claude);
      await new Promise(resolve => server.close(resolve));
      await eventually(() => { rmSync(home, { recursive: true, force: true }); return !existsSync(home); }, "the test home to be removed");
    },
  };
}
