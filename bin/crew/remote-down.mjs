import { machineSshArgs } from "../../lib/machine-ssh-config.mjs";
// #14843: a seat live on the bus but not here is stopped where it runs, over config.json's
// machines.<label>.ssh, and only counts as stopped once it has left the bus.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { signedGet } from "../../hooks/lib/api.mjs";
import { isLocalMachine } from "../../lib/machines.mjs";
import { asString } from "../../lib/decode.mjs";
import { parseJsonOutput, shellQuote } from "./core.mjs";

/** Set on the remote `trantor down`: stop only a seat this machine runs, never a stale-row delete. */
export const DOWN_HERE_ENV = "TRANTOR_DOWN_HERE";
export const notRunningHere = persona => `${persona} is not running on this machine; nothing was stopped`;
const NOT_HERE = /is not running on this machine/;
const SSH_TIMEOUT_MS = 90_000;
const LEAVE_TIMEOUT_MS = 20_000;

export function busConfig(ctx) {
  const dir = ctx.env?.AGENT_BUS_DIR || join(ctx.home || homedir(), ".agent-bus");
  try { return JSON.parse(readFileSync(join(dir, "config.json"), "utf8")); }
  catch { return {}; }
}

export function sshRoutes(config) {
  const routes = new Map();
  for (const [label, entry] of Object.entries(config?.machines ?? {})) {
    const ssh = (asString(entry?.ssh) || "").trim();
    if (ssh && !ssh.startsWith("-")) routes.set(label, ssh);
  }
  return routes;
}

export async function hubPeer(ctx, persona) {
  const response = await signedGet(`${ctx.hub}/peers?project=${encodeURIComponent(ctx.project)}`, { project: ctx.project, timeoutMs: 8000 });
  if (!response.ok) throw new Error(response.reason || response.json?.error || `hub HTTP ${response.status}`);
  return (response.json?.peers ?? []).find(p => p.session === `${persona}:${ctx.project}`) ?? null;
}

function sshDown(ctx, ssh, persona) {
  const remote = `env ${DOWN_HERE_ENV}=1 RELAY_PROJECT=${ctx.project} trantor down ${persona} --json`;
  const r = spawnSync("ssh", [...machineSshArgs(ssh, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"], { env: ctx.env }), ssh, `exec "\${SHELL:-/bin/sh}" -lc ${shellQuote(remote)}`], { encoding: "utf8", timeout: SSH_TIMEOUT_MS, env: ctx.env });
  if (r.error) return { ok: false, reason: r.error.code === "ETIMEDOUT" ? `ssh ${ssh} timed out` : `ssh ${ssh}: ${r.error.message}` };
  const lines = String(r.stdout || "").trim().split("\n");
  const json = parseJsonOutput(lines.at(-1) || "");
  if (json?.ok === true) return { ok: true };
  if (json?.ok === false) return { ok: false, reason: asString(json.reason) || "the remote stop gave no reason" };
  const err = String(r.stderr || "").trim().split("\n").filter(Boolean).at(-1);
  return { ok: false, reason: err || `ssh ${ssh} exited ${r.status}` };
}

const defaults = { peer: hubPeer, ssh: sshDown, pause: sleep, now: Date.now, leaveTimeoutMs: LEAVE_TIMEOUT_MS };

/** A requested seat with no crew row or process here: null = not live (stale cleanup applies),
 *  `{ stopped, machine }` = stopped there and gone from the bus, `{ error }` = still running, and why. */
export async function stopElsewhere(ctx, persona, deps = {}) {
  const { peer, ssh, pause, now, leaveTimeoutMs } = { ...defaults, ...deps };
  if (![persona, ctx.project].every(v => /^[A-Za-z0-9._-]+$/.test(String(v)))) return { error: `${persona}: not a seat name this machine can stop remotely` };
  const config = deps.config ?? busConfig(ctx);
  let row;
  try { row = await peer(ctx, persona); }
  catch (error) { return { error: `${persona}: could not read the bus to find where it runs (${error.message}); nothing was stopped` }; }
  if (!row?.online) return null;
  if (isLocalMachine(row.machine, config)) return null;
  const routes = sshRoutes(config);
  if (row.machine && !routes.has(row.machine)) {
    return { error: `${persona} runs on ${row.machine} and this machine has no ssh route to it: set machines.${row.machine}.ssh in ~/.agent-bus/config.json` };
  }
  // An unlabelled row with no other machine configured is a ghost of a seat that died here.
  const candidates = row.machine ? [row.machine] : [...routes.keys()];
  if (!candidates.length) return null;
  const reasons = [];
  let notRunning = 0;
  for (const machine of candidates) {
    console.log(`  ${persona} runs on ${row.machine ? machine : `another machine; trying ${machine}`}: stopping it there`);
    const result = ssh(ctx, routes.get(machine), persona);
    if (!result.ok) {
      if (NOT_HERE.test(result.reason)) notRunning++;
      reasons.push(`${machine}: ${result.reason}`);
      continue;
    }
    const deadline = now() + leaveTimeoutMs;
    for (;;) {
      let still;
      try { still = (await peer(ctx, persona))?.online === true; }
      catch { still = true; }
      if (!still) return { stopped: true, machine };
      if (now() >= deadline) return { error: `${machine} reported ${persona} stopped, but it is still online on the bus after ${Math.round(leaveTimeoutMs / 1000)}s` };
      await pause(1000);
    }
  }
  // Unlabelled and no configured machine runs it: the row is a ghost, the stale cleanup applies.
  if (!row.machine && notRunning === candidates.length) return null;
  return { error: `${persona} is still running; the stop failed on ${reasons.join("; ")}` };
}
