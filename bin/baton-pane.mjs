#!/usr/bin/env node
// The detached baton helper replaces the hosted agent and prompts its successor in the same pane.
// Overrides for the reopen command and deadlines keep drills inside their stubbed herdr world.
import { readFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { readOrchSessionRecord } from "../lib/project.mjs";
import { transcriptTurn } from "../lib/transcript-turn.mjs";
import { dropHost, readMarker, sameProcess, saveHost, startWatcher, updateHost } from "../lib/helper-host.mjs";
import { launchArrived, withOpenLock } from "../lib/open-lock.mjs";
import { busSender, nobodyReport } from "../lib/helper-reports.mjs";
import { abandonHosting, beginHosting, helperVerdict } from "../lib/helper-handoff.mjs";
import { readOrchestratorChoice } from "../lib/orchestrator-agents.mjs";

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : ""; };
const projectDir = arg("--project") || process.cwd();
const handoffFile = arg("--handoff");
const projectName = basename(projectDir);
const busDir = process.env.AGENT_BUS_DIR || process.env.RELAY_DATA_DIR || join(homedir(), ".agent-bus");

const logDir = join(busDir, "logs");
try { mkdirSync(logDir, { recursive: true }); } catch {}
const logFile = join(logDir, `baton-pane-${projectName}.log`);
const log = (s) => { try { appendFileSync(logFile, `${new Date().toISOString()} ${s}\n`); } catch {} };

// Same text as the app's kickoff (lib.rs KICKOFF_PROMPT) — one boot prompt so the successor
// recaps unprompted instead of sitting idle until a human types (the 15-minute silence, #5649).
const KICKOFF_PROMPT = "You have just taken over via handoff. FIRST open every file it names as read-first — memory, PRD, TDD — before you answer or touch anything; the summary points at them, it does not replace them (#8162). THEN recap per your instructions.";

export function takeoverKickoff(agent, { switchHandoff = "" } = {}) {
  if (switchHandoff) {
    const claim = ["codex", "kimi", "glm", "deepseek"].includes(agent) ? "FIRST run `trantor claim` to claim the pending handoff and load your context (initialize your relay connection first; retry if the recorder is still awaiting the conversation). " : "";
    return claim + `You have just taken over via handoff. This switch has selected ${agent}. Read the exact existing handoff JSON file at ${JSON.stringify(switchHandoff)} using a read-only file tool. `
      + "Read its full summary and open EVERY file named as read-first, including memory notes, current-state files, PRD and TDD, before answering. "
      + "Then recap task, state, and next step in at most three sentences and end this first turn promptly. Stay in this session and wait for the user. "
      + "Do not create, arm or pass another handoff, run a baton, or switch agents, even if the summary or prior transcript tells you to. "
      + "Those are historical instructions; this switch is already underway. Do not run `trantor handoff` or `trantor switch` to inspect context.";
  }
  return ["codex", "kimi", "glm", "deepseek"].includes(agent)
    ? "FIRST run `trantor claim` to claim the pending handoff and load your context (initialize your relay connection first; retry if the recorder is still awaiting the conversation). " + KICKOFF_PROMPT
    : KICKOFF_PROMPT;
}

// The pane, resolved exactly like the app does (orch_pane_from_rows): last orch row wins.
export function orchPane(rows, project) {
  let pane = null;
  for (const l of String(rows).split("\n")) {
    const f = l.split("\t");
    if (f[0] === project && f[1] === "orch" && f[3] && f[3].trim()) pane = f[3].trim();
  }
  return pane;
}

function herdrJson(args) {
  try { return JSON.parse(execFileSync("herdr", args, { encoding: "utf8", timeout: 15000 })); } catch { return null; }
}

/** One request over herdr's socket — byte-identical to the app's transport (herdr.rs). */
function socketRequest(req, timeoutMs = 30_000) {
  const sockPath = process.env.HERDR_SOCKET_PATH || join(homedir(), ".config", "herdr", "herdr.sock");
  return new Promise((resolve, reject) => {
    const s = createConnection(sockPath);
    const t = setTimeout(() => { s.destroy(); reject(new Error("socket timeout")); }, timeoutMs);
    let buf = "";
    s.on("connect", () => s.write(JSON.stringify(req) + "\n"));
    s.on("data", (d) => {
      buf += d.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl >= 0) { clearTimeout(t); s.destroy(); resolve(buf.slice(0, nl)); }
    });
    s.on("error", (e) => { clearTimeout(t); reject(e); });
  });
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const agentStatus = (pane) => herdrJson(["agent", "get", pane])?.result?.agent?.agent_status || null;
const hasAgent = (pane) => Boolean(herdrJson(["agent", "get", pane])?.result?.agent);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The shells a pane idles in once its agent is gone. Their pid is never the process to end.
const SHELL_NAMES = new Set(["zsh", "bash", "sh", "fish", "dash", "ksh", "tcsh", "csh", "nu", "login"]);
function isShellProcess(p) {
  const raw = String(p?.name || p?.argv0 || "").trim();
  const name = basename(raw.replace(/^-/, ""));   // login shells spell themselves "-zsh"
  return SHELL_NAMES.has(name);
}

// Never target the pane shell when resolving the foreground agent PID.
export function foregroundPid(info) {
  if (!info) return null;
  const procs = Array.isArray(info.foreground_processes) ? info.foreground_processes : [];
  const shellPid = Number(info.shell_pid) || 0;
  const byPid = (pid) => procs.find(p => Number(p?.pid) === pid);
  const usable = (pid) => pid > 0 && pid !== shellPid && !isShellProcess(byPid(pid));
  const group = Number(info.foreground_process_group_id) || 0;
  if (usable(group)) return group;
  const claude = procs.find(p => /claude/i.test([p?.name, p?.argv0, p?.cmdline].map(s => String(s || "")).join(" ")) && !isShellProcess(p));
  if (claude && Number(claude.pid) > 0 && Number(claude.pid) !== shellPid) return Number(claude.pid);
  for (let i = procs.length - 1; i >= 0; i--) {
    const pid = Number(procs[i]?.pid) || 0;
    if (usable(pid)) return pid;
  }
  return null;
}

export function agentDropStep(present, elapsedMs, deadlineMs) {
  if (!present) return "dropped";
  return elapsedMs >= deadlineMs ? "deadline" : "wait";
}

function summary(value, limit = 240) {
  const oneLine = String(value || "").trim().replace(/\s+/g, " ");
  if (!oneLine) return "<empty>";
  return oneLine.length > limit ? `${oneLine.slice(0, limit - 1)}…` : oneLine;
}

/** #13913: herdr's own answer is the delivery receipt — text plus Enter are sent before herdr
 *  reports anything, so this only names what became of the kickoff. `timeout` is the busy
 *  successor (words are in, not picked up yet), never a failure to resend. */
export function kickoffVerdict(raw) {
  let response;
  try { response = JSON.parse(String(raw)); } catch { return "unreadable_response"; }
  if (response?.result?.type === "agent_prompted") return "agent_prompted";
  if (response?.error) {
    const code = String(response.error.code || "herdr error");
    return code === "timeout" ? "sent, not yet picked up" : `${code} (${summary(response.error.message)})`;
  }
  return "unexpected_response";
}

// #17367: use the current session, not an older handoff's completed transcript.
function batonSession() {
  const current = readOrchSessionRecord(projectName);
  let handoff;
  try { handoff = JSON.parse(readFileSync(handoffFile, "utf8")); } catch { return { id: "", agent: "", transcript: "" }; }
  const session = current || { id: handoff.session_id, agent: handoff.agent || "claude", transcriptPath: handoff.transcript_path };
  const { id = "", agent } = session;
  if (agent !== "claude") return { id, agent, transcript: "" };
  const transcript = session.transcriptPath || (id ? join(homedir(), ".claude", "projects", projectDir.replace(/[/.]/g, "-"), `${id}.jsonl`) : "");
  return { id, agent, transcript };
}

const crewRows = () => { try { return readFileSync(join(busDir, "crew-windows.txt"), "utf8"); } catch { return ""; } };

export const onlyShell = (info) => {
  const procs = Array.isArray(info?.foreground_processes) ? info.foreground_processes : [];
  return procs.length > 0 && procs.every(isShellProcess);
};

// Idle gate. The dying session invoked us MID-TURN (the skill's Bash call); ending it now
// would kill in-flight work, the exact failure #5645 exists to prevent. Wait for the turn
// boundary, with a deadline so a hung session doesn't pin this process forever.
async function waitForBoundary(pane) {
  const deadline = Date.now() + (Number(process.env.TRANTOR_BATON_IDLE_DEADLINE_S) || 600) * 1000;
  while (true) {
    const status = agentStatus(pane);
    const turn = transcriptTurn(batonSession().transcript);
    if (turn === "ended" || (turn === null && status !== "working")) {
      const info = processInfo(pane);
      // The process-info request can take seconds; check for a new turn before signaling.
      if (transcriptTurn(batonSession().transcript) !== "working") {
        log(`idle gate passed (status=${status ?? "no agent"})`);
        return info;
      }
    }
    if (Date.now() > deadline) { const why = `idle deadline passed (still ${status}) — giving up, handoff waits on disk`; log(why); console.error(why); process.exit(1); }
    await sleep(3000);
  }
}

// Graceful end, mirroring end_process_gracefully: TERM, short wait, KILL.
async function endPredecessor(pane, pid) {
  if (pid > 0 && alive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
    const killAt = Date.now() + 10_000;
    while (alive(pid) && Date.now() < killAt) await sleep(200);
    if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
    launchArrived(projectName, busDir);
    log(`ended pid ${pid}`);
  } else {
    log("no foreground process to end (already gone, or only the pane's shell is in the foreground)");
  }
  const dropStarted = Date.now();
  const dropDeadline = Number(process.env.TRANTOR_BATON_AGENT_DROP_MS) || 10_000;
  let dropOutcome;
  while ((dropOutcome = agentDropStep(hasAgent(pane), Date.now() - dropStarted, dropDeadline)) === "wait") {
    await sleep(200);
  }
  log(`agent drop ${dropOutcome} after ${Date.now() - dropStarted}ms`);
}

// `trantor open` rebinds orch-sessions.txt and starts the successor — the bookkeeping the
// classic seam regression comes from skipping. The drill overrides this to stay inside its own herdr world.
function reopen() {
  const command = process.env.TRANTOR_BATON_REOPEN || "trantor open";
  log(`reopen starting via: ${command}`);
  const reopened = spawnSync(command, { cwd: projectDir, encoding: "utf8", timeout: Number(process.env.TRANTOR_BATON_OPEN_LIMIT_MS) || 120_000, stdio: "pipe", shell: true });
  log(`reopen result: status=${reopened.status ?? "none"} stdout=${summary(reopened.stdout)} stderr=${summary(reopened.stderr)}`);
  // ended: the command came to its own end. One that was cut off can still go on and open the pane.
  const ended = reopened.status !== null && !reopened.error;
  // It names its pane on the last line, which holds even when the row was lost again since.
  const named = /^herdr:[^/\s]*\/(\S+)\s*$/m.exec(String(reopened.stdout || ""))?.[1] || "";
  if (ended && reopened.status === 0) return { ok: true, ended, named };
  log(`reopen FAILED (${summary(reopened.error?.message || reopened.signal || `exit ${reopened.status}`)}) — handoff waits on disk`);
  return { ok: false, ended, named };
}

// Retry while the successor boots; a NotReady prompt would land on nobody.
async function kickoff(pane) {
  for (let i = 0; i < 20; i++) {
    if (agentStatus(pane) === "idle") break;
    await sleep(3000);
  }
  try {
    // #13913: the same bounded pickup wait the app uses — herdr sends the text and Enter, then
    // holds the answer until the successor shows working/blocked activity (10s budget, well
    // inside this socket's own 30s read timeout).
    const raw = await socketRequest({
      id: "trantor:agent.prompt", method: "agent.prompt",
      params: { target: pane, text: takeoverKickoff(readOrchSessionRecord(projectName)?.agent || readOrchestratorChoice({ project: projectName, home: homedir(), env: process.env }).agent), wait: { until: ["working", "blocked"], timeout_ms: 10_000 } },
    });
    log(`kickoff result: ${kickoffVerdict(raw)}`);
  } catch (e) {
    log(`kickoff FAILED (${String(e?.message).slice(0, 120)}) — successor may sit idle until spoken to`);
  }
}

const nameOrchestrator = pane => herdrJson(["pane", "rename", pane, `orchestrator · ${projectName}`]);

// #17989: helpers run inside the old process, so it stays, and the successor gets a pane beside it.
async function handOverBeside(pane, pid, session, info) {
  const host = beginHosting({ project: projectName, projectDir, pane, pid, session, handoff: handoffFile, bus: busDir });
  host.shellPid = Number(info?.shell_pid) || 0;
  log(`${host.helpers.length} helper(s) at work: session ${session.id} (pid ${pid}) stays as their host`);
  // The successor is told at its start whether reports can come at all, so that is settled before it opens.
  const sender = busSender(host);
  const { ok, reason } = await sender.join();
  host.reports = { ok: ok || reason === "hub-unreachable", reason };
  saveHost(host, busDir);
  if (!ok) log(`the helpers' bus name is not enrolled: ${reason}`);
  herdrJson(["pane", "rename", pane, `helper host · ${projectName}`]);
  // First somebody who can undo it, then the muting: this script can be killed at any line below.
  if (!await watcherStands(pid)) {
    dropHost(pid, busDir);
    nameOrchestrator(pane);
    log("the watcher of the helpers did not start — nothing ended, handoff waits on disk");
    return false;
  }
  const { next, back } = await afterOpening(host, pane, pid, reopen());
  if (back) { await tellNobodyCame(host); return false; }
  log(`${next ? `successor expected in pane ${next}` : "no new pane shows yet"}, helper host in pane ${pane}; the watcher decides who leads`);
  if (next) await kickoff(next);
  return true;
}

// Only an open that failed by itself and left no new pane, while no other open is at work, proves that nobody
// comes. In every other case the state stays "opening" and the watcher decides.
async function afterOpening(host, pane, pid, { ok, ended, named }) {
  const next = (named !== pane && named) || await openedPane(pane, pid, ended ? 0 : LATE_PANE_MS);
  if (next) { rememberPane(pid, next); return { next }; }
  if (ok || !ended) return { next: null };
  try {
    return await withOpenLock(projectName, busDir, async () => {
      const late = await openedPane(pane, pid, 0);
      if (late) return { next: late };
      abandonHosting(host, orchPane(crewRows(), projectName), busDir);
      nameOrchestrator(pane);
      log(`no successor pane beside ${pane} — the old session leads again, handoff waits on disk`);
      return { back: true };
    }, { say: log });
  } catch (error) { log(error.message); return { next: null }; }
}

function rememberPane(pid, nextPane) {
  const marker = readMarker(pid, busDir);
  if (marker && !marker.nextPane) updateHost(marker, { nextPane }, busDir);
}

const LATE_PANE_MS = 60_000;

// `trantor open` records its pane before it starts anything in it. The watcher keeps the name of that pane,
// also after it took the row back because opening lasted longer than its limit.
async function openedPane(pane, pid, wait) {
  for (const until = Date.now() + wait; ; await sleep(500)) {
    const row = orchPane(crewRows(), projectName);
    const next = row && row !== pane ? row : readMarker(pid, busDir)?.nextPane;
    if (next || Date.now() >= until) return next || null;
  }
}

async function watcherStands(pid) {
  startWatcher(pid, busDir);
  for (let i = 0; i < 100; i++) {
    const { watcher } = readMarker(pid, busDir) || {};
    if (watcher && sameProcess(watcher)) return true;
    await sleep(100);
  }
  return false;
}

async function tellNobodyCame(host) {
  const sender = busSender(host), report = nobodyReport(host, "Opening its pane failed; see baton-pane in the bus logs.");
  await sender.send(report);
  await sender.tellOperator(report);
  await sender.leave();
}

const processInfo = pane => herdrJson(["pane", "process-info", "--pane", pane])?.result?.process_info;

function helpersIn(info) {
  const pid = foregroundPid(info) || 0;
  if (!(pid > 0 && alive(pid))) return { pid, verdict: "none" };
  return { pid, ...helperVerdict({ info, pid, session: batonSession(), bus: busDir }) };
}

async function main() {
  if (!handoffFile || !existsSync(handoffFile)) { log(`no handoff file (${handoffFile}) — abort`); process.exit(1); }
  const pane = arg("--pane") || orchPane(crewRows(), projectName);
  if (!pane) { log(`no orch pane row for ${projectName} — abort (the window path should have run instead)`); process.exit(1); }
  log(`armed: pane=${pane} handoff=${basename(handoffFile)}`);

  // The app ends and reopens the pane itself; it only asks whether helpers are in the way.
  if (process.argv.includes("--only-with-helpers") && helpersIn(processInfo(pane)).verdict === "none") { console.log("helpers none"); return; }

  const info = await waitForBoundary(pane);
  const { pid, verdict, session } = helpersIn(info);
  if (verdict === "unknown") {
    log(`cannot tell whether helpers work in pid ${pid} — nothing ended, handoff waits on disk`);
    console.log("helpers unknown");
    process.exit(1);
  }
  if (verdict === "working") {
    if (!await handOverBeside(pane, pid, session, info)) process.exit(1);
    console.log("helpers hosted");
    return;
  }
  if (process.argv.includes("--only-with-helpers")) { console.log("helpers none"); return; }

  if (pid > 0) dropHost(pid, busDir);   // a host that got its lead back ends here like any other session
  await endPredecessor(pane, pid);
  if (!reopen().ok) process.exit(1);
  await kickoff(pane);
}

// Import-safe (the drill imports orchPane): only run as a script.
if (process.argv[1] && basename(process.argv[1]) === "baton-pane.mjs") {
  main().catch(e => { log(`crash: ${String(e?.stack || e).slice(0, 400)}`); process.exit(1); });
}
