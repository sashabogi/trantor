#!/usr/bin/env node
// The detached baton helper replaces the hosted agent and prompts its successor in the same pane.
// Overrides for the reopen command and deadlines keep drills inside their stubbed herdr world.
import { readFileSync, existsSync, mkdirSync, appendFileSync, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { join, basename } from "node:path";
import { homedir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { readOrchSessionRecord } from "../lib/project.mjs";
import { asString } from "../lib/decode.mjs";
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
  const sockPath = join(homedir(), ".config", "herdr", "herdr.sock");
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
function batonTranscript() {
  const current = readOrchSessionRecord(projectName);
  let handoff;
  try { handoff = JSON.parse(readFileSync(handoffFile, "utf8")); } catch { return ""; }
  const session = current || { id: handoff.session_id, agent: handoff.agent || "claude", transcriptPath: handoff.transcript_path };
  if (session.agent !== "claude") return "";
  if (session.transcriptPath) return session.transcriptPath;
  return session.id ? join(homedir(), ".claude", "projects", projectDir.replace(/[/.]/g, "-"), `${session.id}.jsonl`) : "";
}

function transcriptTurn(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, 64 * 1024));
    const bytes = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.subarray(0, bytes).toString("utf8").split("\n");
    // A torn last row could be a new prompt; do not reuse an older boundary in that case.
    if (lines.at(-1).trim()) return "working";
    if (size > buffer.length) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { return "working"; }
      if (row?.isSidechain) continue;
      if (row?.type === "system" && row.subtype === "turn_duration") return "ended";
      // Stop-hook summaries can precede a blocked Stop and are not final turn boundaries.
      if (row?.type !== "user" && row?.type !== "assistant") continue;
      const blocks = Array.isArray(row.message?.content) ? row.message.content : [];
      const content = asString(row.message?.content) ?? asString(blocks[0]?.text);
      if (row.type === "user" && (row.isMeta || (content !== null && /<command-name>|<local-command-stdout>/.test(content)))) continue;
      // Claude Code leaves some finished or interrupted turns without a boundary row. Herdr decides those.
      if (row.type === "assistant" && ["end_turn", "stop_sequence"].includes(row.message?.stop_reason)) return null;
      if (row.type === "user" && content?.startsWith("[Request interrupted by user")) return null;
      return "working";
    }
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
  return null;
}

async function main() {
  if (!handoffFile || !existsSync(handoffFile)) { log(`no handoff file (${handoffFile}) — abort`); process.exit(1); }
  const pane = arg("--pane") || orchPane((() => { try { return readFileSync(join(busDir, "crew-windows.txt"), "utf8"); } catch { return ""; } })(), projectName);
  if (!pane) { log(`no orch pane row for ${projectName} — abort (the window path should have run instead)`); process.exit(1); }
  log(`armed: pane=${pane} handoff=${basename(handoffFile)}`);

  // 1. Idle gate. The dying session invoked us MID-TURN (the skill's Bash call); ending it now
  //    would kill in-flight work — the exact failure #5645 exists to prevent. Wait for the turn
  //    boundary, with a deadline so a hung session doesn't pin this process forever.
  const deadline = Date.now() + (Number(process.env.TRANTOR_BATON_IDLE_DEADLINE_S) || 600) * 1000;
  let st, info;
  while (true) {
    st = agentStatus(pane);
    const turn = transcriptTurn(batonTranscript());
    if (turn === "ended" || (turn === null && st !== "working")) {
      info = herdrJson(["pane", "process-info", "--pane", pane])?.result?.process_info;
      // The process-info request can take seconds; check for a new turn before signaling.
      if (transcriptTurn(batonTranscript()) !== "working") break;
    }
    if (Date.now() > deadline) { log(`idle deadline passed (still ${st}) — giving up, handoff waits on disk`); process.exit(1); }
    await sleep(3000);
  }
  log(`idle gate passed (status=${st ?? "no agent"})`);

  // 2. Graceful end, mirroring end_process_gracefully: TERM, short wait, KILL.
  const pid = foregroundPid(info) || 0;
  if (pid > 0 && alive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch {}
    const killAt = Date.now() + 10_000;
    while (alive(pid) && Date.now() < killAt) await sleep(200);
    if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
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

  // 3. Reopen. `trantor open` rebinds orch-sessions.txt and restarts the pane's session — the
  //    bookkeeping the classic seam regression comes from skipping. The drill overrides this to
  //    stay inside its own herdr world.
  const reopen = process.env.TRANTOR_BATON_REOPEN || "trantor open";
  log(`reopen starting via: ${reopen}`);
  const reopened = spawnSync(reopen, { cwd: projectDir, encoding: "utf8", timeout: 120_000, stdio: "pipe", shell: true });
  log(`reopen result: status=${reopened.status ?? "none"} stdout=${summary(reopened.stdout)} stderr=${summary(reopened.stderr)}`);
  if (reopened.error || reopened.status !== 0) {
    log(`reopen FAILED (${summary(reopened.error?.message || reopened.signal || `exit ${reopened.status}`)}) — handoff waits on disk`);
    process.exit(1);
  }

  // 4. Kickoff — retry while the successor boots; a NotReady prompt would land on nobody.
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

// Import-safe (the drill imports orchPane): only run as a script.
if (process.argv[1] && basename(process.argv[1]) === "baton-pane.mjs") {
  main().catch(e => { log(`crash: ${String(e?.stack || e).slice(0, 400)}`); process.exit(1); });
}
