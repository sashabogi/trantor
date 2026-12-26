import { machineSshArgs } from "../../lib/machine-ssh-config.mjs";
// #14850: a seat live on another machine is swapped THERE, by `trantor swap` over its
// machines.<label>.ssh route, and counts only once the replacement is online from that machine.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isLocalMachine } from "../../lib/machines.mjs";
import { asString } from "../../lib/decode.mjs";
import { call, parseJsonOutput, shellQuote } from "./core.mjs";
import { runnerRecord, matchesRunner } from "./processes.mjs";
import { busConfig, hubPeer, sshRoutes } from "./remote-down.mjs";
import { syncLeakDeny } from "./leak-deny-sync.mjs";

/** Set on the remote `trantor swap`: swap only a seat this machine runs, never hop again. */
export const SWAP_HERE_ENV = "TRANTOR_SWAP_HERE";
const SSH_TIMEOUT_MS = 180_000;
const REGISTER_TIMEOUT_MS = 30_000;
// Every argument crosses a remote shell; the allowlist is the quoting.
const SAFE_ARG = /^[A-Za-z0-9._:/@=-]+$/;

/** The swap flags to repeat on the remote machine, from parsed swapOptions. */
export function remoteSwapArgs(options) {
  const args = [options.from, options.replacement];
  for (const [flag, key] of [["--provider", "provider"], ["--model", "model"], ["--task", "task"], ["--difficulty", "difficulty"]]) {
    if (options[key]) args.push(flag, options[key]);
  }
  return args;
}

function sshSwap(ctx, ssh, args) {
  const remote = ["env", `${SWAP_HERE_ENV}=1`, `RELAY_PROJECT=${ctx.project}`, "trantor", "swap", ...args, "--json"].join(" ");
  const r = spawnSync("ssh", [...machineSshArgs(ssh, ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"], { env: ctx.env }), ssh, `exec "\${SHELL:-/bin/sh}" -lc ${shellQuote(remote)}`], { encoding: "utf8", timeout: SSH_TIMEOUT_MS, env: ctx.env });
  if (r.error) return { ok: false, reason: r.error.code === "ETIMEDOUT" ? `ssh ${ssh} timed out` : `ssh ${ssh}: ${r.error.message}` };
  const json = parseJsonOutput(String(r.stdout || "").trim().split("\n").at(-1) || "");
  if (json?.ok === true || json?.ok === false) return json;
  const err = String(r.stderr || "").trim().split("\n").filter(Boolean).at(-1);
  return { ok: false, reason: err || `ssh ${ssh} exited ${r.status}` };
}

const defaults = { peer: hubPeer, ssh: sshSwap, sync: syncLeakDeny, pause: sleep, now: Date.now, registerTimeoutMs: REGISTER_TIMEOUT_MS };

/** The old seat has no crew row and no process here. null = swap here (it is not live elsewhere),
 *  otherwise the swap result from the machine it runs on. */
export async function swapElsewhere(ctx, options, deps = {}) {
  const { peer, ssh, sync, pause, now, registerTimeoutMs } = { ...defaults, ...deps };
  const fail = reason => ({ ok: false, action: "swap", seat: options.from, to: options.agent, moved: [], reason });
  const args = remoteSwapArgs(options);
  if (![ctx.project, ...args].every(v => SAFE_ARG.test(String(v)))) return fail(`${options.from}: a swap argument is not safe to send to another machine; old seat unchanged`);
  const config = deps.config ?? busConfig(ctx);
  let row;
  try { row = await peer(ctx, options.from); }
  catch (error) { return fail(`${options.from}: could not read the bus to find where it runs (${error.message}); old seat unchanged`); }
  if (!row?.online || !row.machine || isLocalMachine(row.machine, config)) return null;
  const routes = sshRoutes(config);
  if (!routes.has(row.machine)) {
    return fail(`${options.from} runs on ${row.machine} and this machine has no ssh route to it: set machines.${row.machine}.ssh in ~/.agent-bus/config.json; old seat unchanged`);
  }
  const route = routes.get(row.machine);
  console.log(`  ${options.from} runs on ${row.machine}: swapping it there`);
  sync(route, { ctx, machine: row.machine });
  const result = ssh(ctx, route, args);
  if (!result.ok) return { ...fail(""), ...result, machine: row.machine, reason: `${row.machine}: ${asString(result.reason) || "the remote swap gave no reason"}` };
  const to = asString(result.to);
  const deadline = now() + registerTimeoutMs;
  for (;;) {
    let joined;
    try { joined = await peer(ctx, to); }
    catch { joined = null; }
    if (joined?.online && joined.machine === row.machine) return { ...result, machine: row.machine };
    if (now() >= deadline) {
      const where = joined?.online ? `online on ${joined.machine || "an unlabelled machine"}` : "not online";
      return { ...result, ok: false, machine: row.machine, reason: `${row.machine} reported the swap done, but ${to} is ${where} on the bus, not on ${row.machine}` };
    }
    await pause(1000);
  }
}

/** On the machine that runs the old seat: the checkout its runner was launched from, read from the
 *  live runner process (`crew-runner.mjs <persona> <dir>`), else from the swap's runner record. */
export function seatDirHere(ctx, persona, exec = call) {
  try {
    const record = JSON.parse(readFileSync(runnerRecord(ctx, ctx.project, persona), "utf8"));
    if (asString(record.dir)) return record.dir;
  } catch {}
  const snapshot = exec("ps", ["-axww", "-o", "command="]);
  if (snapshot.status !== 0) return "";
  const suffix = `crew-runner.mjs ${persona} `;
  for (const line of String(snapshot.stdout || "").split("\n")) {
    const at = line.indexOf(suffix);
    if (at >= 0 && matchesRunner(line, persona, ctx.dir || "", persona, ctx.project)) return line.slice(at + suffix.length).trim().split(" --")[0];
  }
  return "";
}
