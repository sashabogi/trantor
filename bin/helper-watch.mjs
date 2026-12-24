#!/usr/bin/env node
// Detached watcher of one helper host (#17989): bin/helper-watch.mjs --session <id>.
import { execFileSync } from "node:child_process";
import { isMain } from "../lib/is-main.mjs";
import { busDir, readOrchSession } from "../lib/project.mjs";
import { processFamily } from "../lib/session-instances.mjs";
import { readHost, sameProcess, saveHost } from "../lib/helper-host.mjs";
import { createHelperWatch, helperReader, HOURS } from "../lib/helper-watch.mjs";
import { busSender } from "../lib/helper-reports.mjs";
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

/** Asks the session to leave and closes its pane. Never SIGKILL: closing the pane is the last word. */
export async function endSession(host, alive, { call = herdr, wait = EXIT_WAIT_MS } = {}) {
  if (alive && sameProcess(host)) {
    try { process.kill(host.pid, "SIGTERM"); } catch { /* it left by itself */ }
    const until = Date.now() + wait;
    while (sameProcess(host) && Date.now() < until) await sleep(100);
  }
  if (!host.pane) return !sameProcess(host);
  const info = call(["pane", "process-info", "--pane", host.pane])?.result?.process_info;
  // The pane is closed only while it shows the old session or its empty shell.
  if (info && (sameProcess(host) || onlyShell(info))) call(["pane", "close", host.pane]);
  for (let i = 0; i < 50 && sameProcess(host); i++) await sleep(100);
  return !sameProcess(host);
}

async function main() {
  const at = process.argv.indexOf("--session");
  const sid = at > 0 ? process.argv[at + 1] : "";
  const bus = busDir();
  const first = readHost(sid, bus);
  if (first?.state !== "hosting") return;
  const other = first.watcher;
  if (other && other.pid !== process.pid && sameProcess(other)) return;
  const me = { pid: process.pid, start: processFamily(process.pid)?.start || "" };
  saveHost({ ...first, watcher: me }, bus);
  await sleep(Math.min(POLL_MS, 500));
  if (readHost(sid, bus)?.watcher?.pid !== process.pid) return;

  const sender = busSender(first);
  let presentAt = 0, failedAt = 0;
  const watch = createHelperWatch({
    now: Date.now,
    load: () => readHost(sid, bus),
    save: host => { if (readHost(sid, bus)) saveHost(host, bus); },
    alive: sameProcess,
    ready(host) {
      const lead = readOrchSession(host.project);
      return !!lead && lead !== sid;
    },
    helpers: helperReader(first.transcript),
    turn: turnOf,
    end: endSession,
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
  }, { quietMs: setting("TRANTOR_HELPER_QUIET_MS", 30_000), maxMs: setting("TRANTOR_HELPER_HOST_MAX_H", 12) * HOURS });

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
