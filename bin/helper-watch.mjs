#!/usr/bin/env node
// Detached watcher of one helper host (#17989): bin/helper-watch.mjs --session <id>.
import { execFileSync } from "node:child_process";
import { isMain } from "../lib/is-main.mjs";
import { busDir } from "../lib/project.mjs";
import { processFamily } from "../lib/session-instances.mjs";
import { dropHost, provenProcess, readHost, sameProcess, saveHost, successorLeads } from "../lib/helper-host.mjs";
import { pointOrchestratorTo } from "../lib/helper-handoff.mjs";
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

function turnOf(host) {
  const turn = transcriptTurn(host.transcript);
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

/** Asks the session to leave and closes its pane. Only the marked process is ever signalled, and never with SIGKILL. */
export async function endSession(host, alive, { call = herdr, wait = EXIT_WAIT_MS } = {}) {
  if (alive) {
    if (!provenProcess(host)) return false;
    try { process.kill(host.pid, "SIGTERM"); } catch { /* it left by itself */ }
    const until = Date.now() + wait;
    while (sameProcess(host) && Date.now() < until) await sleep(100);
  }
  if (host.pane && stillItsPane(host, call(["pane", "process-info", "--pane", host.pane])?.result?.process_info)) call(["pane", "close", host.pane]);
  for (let i = 0; i < 50 && sameProcess(host); i++) await sleep(100);
  return !sameProcess(host);
}

function paneActions(sid, bus) {
  const rename = (host, name) => herdr(["pane", "rename", host.pane, `${name} · ${host.project}`]);
  return {
    takenOver(host) {
      pointOrchestratorTo(host.nextPane, { project: host.project, from: host.pane, bus });
      rename(host, "helper host");
      // After a reboot herdr starts this conversation again: as an ordinary session, without the leader's badge.
      herdr(herdrSessionArgs({ pane: host.pane, agent: "claude", sessionId: sid, resumeArgv: ["env", "-u", "TRANTOR_ORCH", "claude", "--resume", sid] }));
    },
    giveBack(host) {
      pointOrchestratorTo(host.pane, { project: host.project, from: host.nextPane, bus });
      rename(host, "orchestrator");
    },
  };
}

async function main() {
  const at = process.argv.indexOf("--session");
  const sid = at > 0 ? process.argv[at + 1] : "";
  const bus = busDir();
  const mine = () => { const host = readHost(sid, bus); return host?.watcher?.pid === process.pid ? host : null; };
  const first = readHost(sid, bus);
  if (!first || first.state === "ended") return;
  const other = first.watcher;
  if (other && other.pid !== process.pid && sameProcess(other)) return;
  saveHost({ ...first, watcher: { pid: process.pid, start: processFamily(process.pid)?.start || "" } }, bus);
  await sleep(Math.min(POLL_MS, 500));
  if (!mine()) return;

  const sender = busSender(first);
  let presentAt = 0, failedAt = 0;
  const watch = createHelperWatch({
    now: Date.now,
    load: mine,
    save: host => { if (mine()) saveHost(host, bus); },
    drop: () => dropHost(sid, bus),
    alive: sameProcess,
    leads: successorLeads,
    helpers: helperReader(first.transcript),
    turn: turnOf,
    commands: shellCommands,
    end: endSession,
    tellOperator: report => sender.tellOperator(report),
    ...paneActions(sid, bus),
    async present(status) {
      if (Date.now() - presentAt < PRESENT_MS) return;
      presentAt = Date.now();
      await sender.present(status);
    },
    async send(report) {
      if (Date.now() - failedAt < Math.min(30_000, POLL_MS * 6)) return { ok: false };
      const sent = await sender.send(report);
      say(`${sid} report ${report.key.slice(0, 80)}: ${sent.ok ? "sent" : `not sent (${sent.json?.error || sent.reason || sent.status})`}`);
      if (!sent.ok) failedAt = Date.now();
      return sent;
    },
  }, { quietMs: setting("TRANTOR_HELPER_QUIET_MS", 30_000), maxMs: setting("TRANTOR_HELPER_HOST_MAX_H", 12) * HOURS,
    takeoverMs: setting("TRANTOR_HELPER_TAKEOVER_MS", 300_000) });

  say(`${sid} watching the helpers of ${first.project} (process ${first.pid}, pane ${first.pane || "none"})`);
  for (;;) {
    let outcome = "wait";
    try { outcome = await watch.step(); } catch (error) { say(`${sid} ${error.stack || error}`); }
    if (outcome === "stop") break;
    await sleep(POLL_MS);
  }
  await sender.leave();
  say(`${sid} done`);
}

if (isMain(import.meta.url)) main().catch(error => { say(String(error.stack || error)); process.exit(1); });
