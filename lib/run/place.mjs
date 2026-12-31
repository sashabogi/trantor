// #18253: where a job of `trantor run` goes: the machine named, else the default machine, else this one.
// #19113: with no machine named, the hub's keeper chooses first: the configured default is a
// preference, not the only choice, and another machine being unusable never lands the job here.
import { knownMachines, machineSelf, isLocalMachine, readMachinesConfig, runMachineCommand, SSH_ROUTE, sshCommand } from "../machines.mjs";
import { seatPlacement, configuredMachine } from "../seat-placement.mjs";
import { assessMachine } from "../../hub/machine-keeper.mjs";
import { placeFromHub, refreshStaleBeat, reportPlacement } from "../machine-placement.mjs";
import { shellQuote } from "../../bin/crew/core.mjs";
import { MIN_START_FREE_PCT } from "../disk.mjs";
import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_MIN_FREE_MB = 2048;
const MB = 1024 * 1024;
// How often a waiting run asks the keeper again; the reservation TTL is 10 minutes either way.
export const PLACE_POLL_MS = 15_000;
// #19274 J: a run outlives the 10-minute reservation TTL, so it renews its slot while it lives.
export const RESERVATION_RENEW_MS = Number(process.env.KEEPER_RESERVATION_RENEW_MS || 5 * 60 * 1000);
// Folder names that need no quoting in any shell, because rsync hands them to one.
const PLAIN_PATH = /^\/[A-Za-z0-9_@%+=:,./-]+$/;
const PROBE = `command -v rsync >/dev/null || { echo "rsync is not installed there" >&2; exit 3; }
runs="\${AGENT_BUS_DIR:-\${RELAY_DATA_DIR:-$HOME/.agent-bus}}/runs"
(umask 077 && mkdir -p "$runs") && echo "$runs" && uname -s && trantor machine self --json`;

/** Free memory in bytes from the machine's health reading, or null when it says nothing. Macs report no share
 *  of available memory, and the reading of an older CLI there is always 100. */
export function freeMemory(health, system) {
  const { memTotal, memPressurePct } = health ?? {};
  if (system === "Darwin" || !Number.isFinite(memTotal) || !Number.isFinite(memPressurePct)) return null;
  return memTotal * (100 - memPressurePct) / 100;
}

// #18948: the same 5% floor as the local starter, judged on the machine the job would run on.
export function freeDisk(health) {
  const { diskFree, diskTotal } = health ?? {};
  if (!Number.isFinite(diskFree) || !Number.isFinite(diskTotal) || diskTotal <= 0) return null;
  return { free: diskFree, total: diskTotal, pct: 100 * diskFree / diskTotal };
}

const firstLine = error => error.message.replace(/^(?:ssh: )+/, "").split("\n").map(line => line.trim()).find(Boolean) || "no answer";

/** Asks the machine itself: where runs live, and the health reading its heartbeat sends. */
function look(row, run) {
  if (!SSH_ROUTE.test(row.ssh)) throw new Error("it has no valid SSH route");
  const [runs, system, text] = sshCommand(row.ssh, `exec sh -c ${shellQuote(PROBE)}`, run).split("\n").slice(-3);
  const { machine, health } = JSON.parse(text);
  if (machine !== row.label) throw new Error("its SSH route now reaches a different machine");
  if (!PLAIN_PATH.test(runs)) throw new Error(`its folder ${runs} has characters that do not work with rsync`);
  return { runs, free: freeMemory(health, system), disk: freeDisk(health) };
}

/** { here, why } or { target }. A machine that was named never falls back: its error is thrown. */
export function placeRun({ asked, project, config, run }) {
  const place = seatPlacement({ asked, project, config });
  if (place.meant) return { here: true, why: `the default machine ${place.meant} has not been added` };
  if (!place.machine) return { here: true, why: asked ? "" : place.why };
  const row = knownMachines(config).find(one => one.label === place.machine);
  if (!row) throw new Error(`${asked} is not an added machine. trantor machine list shows the ones there are.`);
  let seen;
  try { seen = look(row, run); }
  catch (error) {
    if (asked) throw new Error(`${row.name} cannot be used: ${firstLine(error)}`);
    return { here: true, why: `${row.name} cannot be used: ${firstLine(error)}` };
  }
  const minimum = Number.isFinite(config.runMinFreeMb) ? config.runMinFreeMb : DEFAULT_MIN_FREE_MB;
  if (!asked && seen.free !== null && seen.free < minimum * MB) {
    return { here: true, why: `${row.name} has ${Math.round(seen.free / MB)} MB of memory free, less than the ${minimum} MB in runMinFreeMb` };
  }
  if (seen.disk && seen.disk.pct < MIN_START_FREE_PCT) {
    const why = `${row.name} has only ${seen.disk.pct.toFixed(1)}% disk free, under the ${MIN_START_FREE_PCT}% floor`;
    if (asked) throw new Error(`${row.name} cannot be used: ${why}`);
    return { here: true, why: `${row.name} cannot be used: ${why}` };
  }
  return { target: { ...row, runs: seen.runs } };
}

// The local machine through the keeper's eyes: a full local machine refuses heavy jobs too. The
// same probe the remote check uses (`trantor machine self --json` on PATH), so a test world can
// stub it; a machine where the probe fails falls back to reading its own health directly.
export function localMachineState(config = readMachinesConfig(), run = runMachineCommand, now = Date.now()) {
  let health;
  try { health = JSON.parse(run("trantor", ["machine", "self", "--json"]))?.health; } catch { health = null; }
  if (!health?.memTotal) health = machineSelf(config).health;
  return { machine: String(health.machine || machineSelf(config).machine), ...assessMachine({ ...health, ts: now }, { nowMs: now }) };
}

const usable = (seen, config) => {
  const minimum = Number.isFinite(config.runMinFreeMb) ? config.runMinFreeMb : DEFAULT_MIN_FREE_MB;
  if (seen.free !== null && seen.free < minimum * MB) return `${Math.round(seen.free / MB)} MB of memory free, less than the ${minimum} MB in runMinFreeMb`;
  if (seen.disk && seen.disk.pct < MIN_START_FREE_PCT) return `only ${seen.disk.pct.toFixed(1)}% disk free, under the ${MIN_START_FREE_PCT}% floor`;
  return "";
};

export const noneLine = machines => {
  const said = machines.filter(m => m.reason).slice(0, 3).map(m => `${m.machine} ${m.state} (${m.reason})`);
  return said.length ? `no machine is free: ${said.join("; ")}` : "no machine is free";
};

/** With no machine named, ask the keeper first; hub away (an older hub, a lost connection, even
 *  mid-wait) means today's local rules, said in one line. Every offered machine is tried at once;
 *  one that fails the client's own checks is given back and the keeper is asked again immediately
 *  with the machines already tried, so a refusal takes the next machine instead of eating a slot. */
export async function placeRunHubFirst({ asked, project, config, run, waitMs = 0, say = () => {}, place = placeFromHub, report = reportPlacement, refresh = refreshStaleBeat, pause = sleep, now = Date.now, exclude: alreadyTried = [], env = process.env } = {}) {
  if (asked) return { ...placeRun({ asked, project, config, run }), named: true };
  // A person's pin always wins, like `up`: no hub ask at all.
  if (env.TRANTOR_UP_HERE === "1") return { here: true, why: "a person set TRANTOR_UP_HERE=1 — the run stays here" };
  const prefer = configuredMachine(project, config).machine;
  // The keeper only knows machines that beat: a configured default it reads as "away" is probed
  // over SSH first (the old rules), the fresh sample posted as a beat — said with its reason.
  if (prefer) {
    const refreshed = await refresh(project, prefer).catch(() => ({ state: "unknown" }));
    if (refreshed.state === "probed") say(`${prefer} had no fresh heartbeat — probed over SSH: ${refreshed.now}; the keeper judges it on the fresh beat`);
    else if (refreshed.state === "away" && refreshed.now) say(`${prefer} has no fresh heartbeat — probed over SSH: ${refreshed.now}`);
  }
  const deadline = now() + waitMs;
  let reported = false;
  for (;;) {
    const tried = alreadyTried.map(machine => ({ machine, reason: "it could not start the job" }));
    let answer = await place(project, { kind: "run", count: 1, prefer, exclude: tried.map(row => row.machine) });
    if (!answer.ok) {
      // A failed hub answer (401/403/500/clock/lost) never means "here" by itself: the reason is
      // said, a named machine is used, and with none named nothing starts.
      if (answer.failed) {
        say(`the hub could not place the job: ${answer.reason}`);
        const legacy = placeRun({ asked: "", project, config, run });
        if (legacy.target) return { ...legacy, hubFailed: answer.reason };
        if (legacy.here && /names this machine/.test(legacy.why)) return { ...legacy, hubFailed: answer.reason };
        return { none: true, hubFailed: answer.reason, why: legacy.why, noMachineNamed: !configuredMachine(project, config).machine };
      }
      const legacy = placeRun({ asked: "", project, config, run });
      if (!legacy.target) {
        const local = localMachineState(config, run, now());
        if (local.state === "full") return { ...legacy, localFull: local.reason };
      }
      return { ...legacy, hubAway: true };
    }
    // Advise mode: one line says what the keeper would have chosen; the usual rules decide.
    if (answer.advisory) {
      const chosen = answer.advice.placements[0];
      say(chosen
        ? `the keeper would have chosen ${chosen.machine}${chosen.reason ? ` (${chosen.reason})` : ""} — the usual rules decide`
        : `the keeper would have chosen nobody (${noneLine(answer.advice.machines)}) — the usual rules decide`);
      return { ...placeRun({ asked: "", project, config, run }), advisory: true };
    }
    // The keeper knows nothing (a hub restart before any beat landed): an all-"away" answer with
    // nothing placed is ignorance, not refusal — today's rules decide, said in one line.
    if (!(answer.placements ?? []).length && !(answer.machines ?? []).some(m => m.state !== "away")) {
      say("no fresh machine heartbeat — the keeper knows nothing yet; using the usual rules");
      return { ...placeRun({ asked: "", project, config, run }), hubAway: true };
    }
    // Try every placement; failures are returned and the keeper is asked again at once.
    let placements = answer.placements ?? [];
    for (let guard = 0; guard < 50 && placements.length; guard += 1) {
      const fresh = placements.filter(p => !tried.some(row => row.machine === p.machine));
      if (!fresh.length) break;
      for (const p of fresh) {
        const giveBack = reason => {
          tried.push({ machine: p.machine, reason });
          return report(project, p.reservation?.id, { failed: true, reason }).catch(() => {});
        };
        if (isLocalMachine(p.machine, config)) {
          const local = localMachineState(config, run, now());
          if (local.state !== "full") return { here: true, hub: true, hubHere: true, why: "the hub chose this machine", machine: local.machine, reservation: p.reservation };
          await giveBack(local.reason);
          continue;
        }
        const row = knownMachines(config).find(one => one.label === p.machine);
        if (!row) { await giveBack("it is not an added machine here"); continue; }
        let seen, why = "";
        try { seen = look(row, run); why = usable(seen, config); } catch (error) { why = firstLine(error); }
        if (why) { await giveBack(why); continue; }
        return { target: { ...row, runs: seen.runs }, reservation: p.reservation, hub: true };
      }
      answer = await place(project, { kind: "run", count: 1, prefer, exclude: tried.map(row => row.machine) });
      if (!answer?.ok) {
        // Hub away mid-wait: like a dead hub on the first ask, today's rules decide, said in one line.
        if (answer?.failed) {
          say(`the hub could not place the job: ${answer.reason}`);
          const legacy = placeRun({ asked: "", project, config, run });
          if (legacy.target) return { ...legacy, hubFailed: answer.reason };
          if (legacy.here && /names this machine/.test(legacy.why)) return { ...legacy, hubFailed: answer.reason };
          return { none: true, hubFailed: answer.reason, why: legacy.why, noMachineNamed: !configuredMachine(project, config).machine };
        }
        say("the hub went away — using the usual rules");
        return { ...placeRun({ asked: "", project, config, run }), hubAway: true };
      }
      placements = answer.placements ?? [];
    }
    if (now() >= deadline) {
      if (!reported) say(tried.length ? `no machine could take it: ${tried.slice(0, 3).map(row => `${row.machine} (${row.reason})`).join("; ")}` : noneLine(answer.machines));
      return { none: true, machines: answer.machines };
    }
    if (!reported) { say(noneLine(answer.machines)); reported = true; }
    await pause(PLACE_POLL_MS);
  }
}
