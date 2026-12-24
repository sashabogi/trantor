#!/usr/bin/env node
// Detached watcher of one helper host (#17989): bin/helper-watch.mjs --host <pid>.
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isMain } from "../lib/is-main.mjs";
import { busDir } from "../lib/project.mjs";
import { processFamily } from "../lib/session-instances.mjs";
import { dropHost, listHosts, provenProcess, readHost, readMarker, sameProcess, successorOf, updateHost } from "../lib/helper-host.mjs";
import { orchestratorPane, pointOrchestratorTo } from "../lib/helper-handoff.mjs";
import { transcriptsOf } from "../lib/own-process.mjs";
import { leaderProcesses, paneOfProcess } from "../lib/leader.mjs";
import { openAtWork } from "../lib/open-lock.mjs";
import { STATES } from "../lib/helper-states.mjs";
import { createHelperWatch, helperReader, HOURS } from "../lib/helper-watch.mjs";
import { busSender } from "../lib/helper-reports.mjs";
import { herdrSessionArgs } from "../lib/herdr-integration.mjs";
import { transcriptTurn } from "../lib/transcript-turn.mjs";
import { onlyShell } from "./baton-pane.mjs";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const setting = (name, fallback) => Number(process.env[name]) || fallback;
const POLL_MS = setting("TRANTOR_HELPER_POLL_MS", 5000);
const PRESENT_MS = 60_000;
const EXIT_WAIT_MS = setting("TRANTOR_HELPER_EXIT_MS", 60_000);
const say = line => console.error(`${new Date().toISOString()} ${line}`);

function herdr(args) {
  try { return JSON.parse(execFileSync("herdr", args, { encoding: "utf8", timeout: 15_000 }) || "{}"); } catch { return null; }
}

const infoOf = pane => herdr(["pane", "process-info", "--pane", pane])?.result?.process_info ?? null;

function turnOf(host, bus) {
  // The conversation written last is the one this process is in.
  const newest = transcriptsOf(host, bus).filter(existsSync).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];
  const turn = newest ? transcriptTurn(newest) : null;
  if (turn !== null) return turn;
  const status = herdr(["agent", "get", host.pane])?.result?.agent?.agent_status;
  return status === "working" || status === "busy" ? "working" : "ended";
}

/** Shell commands Claude Code itself started and that still run: its direct children under a shell snapshot. */
export function shellCommands(host, list = () => execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 })) {
  let rows;
  try { rows = list().split("\n"); } catch { return [{ pid: 0, command: "unknown, the process list could not be read" }]; }
  return rows.flatMap(row => {
    const [, pid, ppid, command] = /^\s*(\d+)\s+(\d+)\s+([\s\S]+)$/.exec(row) || [];
    if (Number(ppid) !== Number(host.pid) || !command.includes("shell-snapshots")) return [];
    return [{ pid: Number(pid), command: (/eval '([\s\S]*)/.exec(command)?.[1] || command).slice(0, 200) }];
  });
}

/** The pane still shows the marked session, or the shell it left behind. Pane ids are used again. */
function stillItsPane(host, info) {
  if (!info) return false;
  const inFront = (info.foreground_processes || []).some(row => Number(row?.pid) === Number(host.pid));
  if (inFront) return provenProcess(host);
  return !sameProcess(host) && onlyShell(info) && !!host.shellPid && Number(info.shell_pid) === host.shellPid;
}

/** Asks the session to leave and closes its pane. Only the marked process is ever signalled, never with SIGKILL, and only while now() still says so. */
export async function endSession(host, alive, { now = () => host, info = infoOf, close = pane => herdr(["pane", "close", pane]), wait = EXIT_WAIT_MS } = {}) {
  const allowed = () => { const marker = now(); return !!marker && !!STATES[marker.state]?.signals && Number(marker.pid) === Number(host.pid) && marker.since === host.since; };
  if (alive) {
    if (!allowed() || !provenProcess(host)) return false;
    try { process.kill(host.pid, "SIGTERM"); } catch { /* it left by itself */ }
    const until = Date.now() + wait;
    while (sameProcess(host) && Date.now() < until) await sleep(100);
  }
  if (host.pane && allowed() && stillItsPane(host, info(host.pane))) close(host.pane);
  for (let i = 0; i < 50 && sameProcess(host); i++) await sleep(100);
  return !sameProcess(host);
}

function paneActions(bus) {
  const rename = (host, name) => herdr(["pane", "rename", host.pane, `${name} · ${host.project}`]);
  return {
    takenOver(host) {
      rename(host, "helper host");
      pointOrchestratorTo(host.nextPane, { project: host.project, from: host.pane, bus });
      // After a reboot herdr starts this conversation again: as an ordinary session, without the leader's badge.
      herdr(herdrSessionArgs({ pane: host.pane, agent: "claude", sessionId: host.sessionId, resumeArgv: ["env", "-u", "TRANTOR_ORCH", "claude", "--resume", host.sessionId] }));
    },
    giveBack(host) {
      rename(host, "orchestrator");
      pointOrchestratorTo(host.pane, { project: host.project, from: host.nextPane, bus });
    },
  };
}

async function main() {
  const at = process.argv.findIndex(arg => arg === "--host" || arg === "--session");
  const bus = busDir();
  const first = at > 0 ? readHost(process.argv[at + 1], bus) : null;
  if (!first || first.state === "ended") return;
  const { pid } = first;
  const mine = () => { const host = readMarker(pid, bus); return host?.watcher?.pid === process.pid && host.since === first.since ? host : null; };
  const other = first.watcher;
  if (other && other.pid !== process.pid && sameProcess(other)) return;
  if (!updateHost(first, { watcher: { pid: process.pid, start: processFamily(process.pid)?.start || "" } }, bus)) return;
  await sleep(Math.min(POLL_MS, 500));
  if (!mine()) return;

  const sender = busSender(first);
  let presentAt = 0, failedAt = 0;
  const watch = createHelperWatch({
    now: Date.now,
    load() {
      const host = mine(), row = host && !STATES[host.state].reports ? orchestratorPane(host.project, bus) : "";
      return row && row !== host.pane ? { ...host, nextPane: row } : host;
    },
    save: host => updateHost(host, {}, bus),
    // Another command can write the rows back as it had read them before the change.
    // The row of a leader whose pane got another id is taken out as dead: its process says where it is now.
    leading(host) {
      const row = orchestratorPane(host.project, bus);
      if (row && row !== host.pane) return;
      const pane = paneOfProcess(leaderProcesses(host.project, bus), herdr) || (row ? host.nextPane : "");
      if (pane) pointOrchestratorTo(pane, { project: host.project, from: row, bus });
    },
    waiting(host) {
      // Dropped or replaced since this look began: then nothing here is this watcher's to change.
      if (!updateHost(host, {}, bus)) return;
      // An open that finished after the limit has taken the row along; without a successor it stays here.
      if (host.state === "returned" && orchestratorPane(host.project, bus) === host.nextPane) paneActions(bus).giveBack(host);
    },
    drop: () => { if (mine()) dropHost(pid, bus); },
    alive: sameProcess,
    successor: host => !!successorOf(host, host.nextPane ? infoOf(host.nextPane) : null, bus),
    opening: host => !!openAtWork(host.project, bus),
    helpers: helperReader(() => transcriptsOf(first, bus)),
    turn: host => turnOf(host, bus),
    commands: shellCommands,
    end: (host, alive) => endSession(host, alive, { now: mine }),
    tellOperator: report => sender.tellOperator(report),
    ...paneActions(bus),
    async present(status) {
      if (Date.now() - presentAt < PRESENT_MS) return;
      presentAt = Date.now();
      await sender.present(status);
    },
    async send(report) {
      if (Date.now() - failedAt < Math.min(30_000, POLL_MS * 6)) return { ok: false };
      const sent = await sender.send(report);
      say(`${pid} report ${report.key.slice(0, 80)}: ${sent.ok ? "sent" : `not sent (${sent.json?.error || sent.reason || sent.status})`}`);
      if (!sent.ok) failedAt = Date.now();
      return sent;
    },
  }, { quietMs: setting("TRANTOR_HELPER_QUIET_MS", 30_000), maxMs: setting("TRANTOR_HELPER_HOST_MAX_H", 12) * HOURS,
    takeoverMs: setting("TRANTOR_HELPER_TAKEOVER_MS", 300_000) });

  say(`${pid} watching the helpers of ${first.project} (process ${first.pid}, pane ${first.pane || "none"})`);
  for (;;) {
    let outcome = "wait";
    try { outcome = await watch.step(); } catch (error) { say(`${pid} ${error.stack || error}`); }
    if (outcome === "stop") break;
    await sleep(POLL_MS);
  }
  if (!listHosts({ project: first.project, bus }).length) await sender.leave();
  say(`${pid} done`);
}

if (isMain(import.meta.url)) main().catch(error => { say(String(error.stack || error)); process.exit(1); });
