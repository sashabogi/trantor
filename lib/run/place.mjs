// #18253: where a job of `trantor run` goes: the machine named, else the default machine, else this one.
import { knownMachines, SSH_ROUTE, sshCommand } from "../machines.mjs";
import { seatPlacement } from "../seat-placement.mjs";
import { shellQuote } from "../../bin/crew/core.mjs";

export const DEFAULT_MIN_FREE_MB = 2048;
const MB = 1024 * 1024;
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

const firstLine = error => error.message.replace(/^(?:ssh: )+/, "").split("\n").map(line => line.trim()).find(Boolean) || "no answer";

/** Asks the machine itself: where runs live, and the health reading its heartbeat sends. */
function look(row, run) {
  if (!SSH_ROUTE.test(row.ssh)) throw new Error("it has no valid SSH route");
  const [runs, system, text] = sshCommand(row.ssh, `exec sh -c ${shellQuote(PROBE)}`, run).split("\n").slice(-3);
  const { machine, health } = JSON.parse(text);
  if (machine !== row.label) throw new Error("its SSH route now reaches a different machine");
  if (!PLAIN_PATH.test(runs)) throw new Error(`its folder ${runs} has characters that do not work with rsync`);
  return { runs, free: freeMemory(health, system) };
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
  return { target: { ...row, runs: seen.runs } };
}
