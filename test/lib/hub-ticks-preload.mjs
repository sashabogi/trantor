// #17931: only test/lib/test-hub.mjs loads this, with --import, into the hub it starts. The hub's timed work then
// waits to be asked for, and its clock can be moved ahead. The hub itself has no way in: this file is not shipped.
import { syncBuiltinESMExports } from "node:module";
import timers from "node:timers";

const names = ["overseerTick", "dutyTick", "reapStaleCards", "reapAbandonedContracts", "prunePeers",
  "sweepPresence", "handoffTick", "captureTick", "promptSweep", "persist"];
const NEVER = 2 ** 31 - 1;
const work = new Map();
const { setInterval, setTimeout } = globalThis;
const hold = start => (run, ms, ...args) => {
  if (!names.includes(run?.name)) return start(run, ms, ...args);
  work.set(run.name, run);
  return start(() => {}, NEVER);
};
globalThis.setInterval = timers.setInterval = hold(setInterval);
globalThis.setTimeout = hold(setTimeout);
syncBuiltinESMExports();

const realNow = Date.now;
let ahead = Number(process.env.TRANTOR_TEST_CLOCK_AHEAD || 0);
Date.now = () => realNow() + ahead;

process.on("message", async ({ id, name, later }) => {
  try {
    ahead += later;
    if (name && !work.has(name)) throw new Error(`the hub has no timed work called ${name}; it has ${[...work.keys()].join(", ")}`);
    await work.get(name)?.();
    process.send({ id });
  } catch (error) { process.send({ id, error: error.message }); }
});
process.on("disconnect", () => process.exit());
