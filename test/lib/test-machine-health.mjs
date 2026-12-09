// #13920: the heartbeat payload from a fake os — pure arithmetic, no /proc, no shell-outs.
import assert from "node:assert/strict";
import { healthPayload, defaultOs, HEALTH_BEAT_MS, HEALTH_STALE_MS } from "../../lib/machine-health.mjs";

// remotehost's shape per the operator: 16 cores, 62 GB. loadavg 5.5 over 16 cores = 34%.
const GiB = 2 ** 30;
const fakeOs = {
  cpus: () => Array.from({ length: 16 }, () => ({})),
  loadavg: () => [5.5, 4.25, 3.1],
  totalmem: () => 62 * GiB,
  freemem: () => 41 * GiB,
};

const ts = 1_700_000_000_000;
const p = healthPayload(fakeOs, "remotehost", () => ts);

assert.equal(p.machine, "remotehost");
assert.equal(p.cpuPct, 34, `1-min loadavg / cores as a rounded percent (got ${p.cpuPct})`);
assert.equal(p.memUsed, 21 * GiB, "used = total - free");
assert.equal(p.memTotal, 62 * GiB);
assert.equal(p.ts, ts, "the caller's clock stamps ts");

// A machine oversubscribed past its cores must NOT cap at 100 — that would hide the overload.
const hot = healthPayload({ ...fakeOs, loadavg: () => [24, 20, 18] }, "remotehost", () => ts);
assert.equal(hot.cpuPct, 150, "load above the core count reads above 100%");

// An os that answers nothing usable degrades to nulls, never to invented numbers.
const blind = healthPayload({ cpus: () => [], loadavg: () => [NaN], totalmem: () => NaN, freemem: () => NaN }, "remotehost", () => ts);
assert.equal(blind.cpuPct, null);
assert.equal(blind.memUsed, null);
assert.equal(blind.memTotal, null);

// #14653: the extended beat — cores, memory pressure, swap and disk. An os WITHOUT the new
// sources (the pre-#14653 fake) still produces a valid payload with nulls, so the beat stays
// backward compatible with every hub.
assert.equal(p.cores, 16, "cores from the cpu count");
assert.equal(p.memPressurePct, null, "no memAvailable source → pressure null, never a guess");
assert.equal(p.swapUsed, null, "no swap source → null");
assert.equal(p.swapTotal, null);
assert.equal(p.diskFree, null, "no disk source → null");
assert.equal(p.diskTotal, null);

const fullOs = {
  ...fakeOs,
  memAvailable: () => 50 * GiB,
  swap: () => ({ used: 1 * GiB, total: 4 * GiB }),
  disk: () => ({ free: 120 * GiB, total: 480 * GiB }),
};
const full = healthPayload(fullOs, "remotehost", () => ts);
assert.equal(full.memPressurePct, 19, "(62-50)/62 rounded: pressure is the unavailable share");
assert.equal(full.swapUsed, 1 * GiB, "swap pair passes through");
assert.equal(full.swapTotal, 4 * GiB);
assert.equal(full.diskFree, 120 * GiB, "disk pair passes through (free-first sources convert to used/total)");
assert.equal(full.diskTotal, 480 * GiB);

// Free-first disk sources and implausible sources: null, not a wrong number.
assert.equal(healthPayload({ ...fullOs, disk: () => ({ free: 999 * GiB, total: 480 * GiB }) }, "n", () => ts).diskFree, null,
  "disk free above total is refused, not clamped");
assert.equal(healthPayload({ ...fullOs, swap: () => { throw new Error("no sysctl"); } }, "n", () => ts).swapUsed, null,
  "a throwing swap source reads null");
assert.equal(healthPayload({ ...fullOs, memAvailable: () => -5 }, "n", () => ts).memPressurePct, null,
  "a negative available reads null");
assert.equal(healthPayload({ ...fullOs, memAvailable: () => 99 * GiB }, "n", () => ts).memPressurePct, 0,
  "available above total clamps pressure to 0, not negative");

// The runner calls it with no clock argument; that default path took a seat runner down on
// 0.18.131 ("now is not a function"). The real os module and the default clock must work.
const before = Date.now();
const live = healthPayload(defaultOs, "remotehost");
assert.ok(live.ts >= before && live.ts <= Date.now(), "default clock stamps the current time");
assert.ok(live.memTotal > 0 && Number.isFinite(live.cpuPct), "real os numbers come through");
assert.ok(live.cores > 0, "cores from the real os");
assert.ok(live.diskTotal === null || live.diskTotal > 0, "real disk is a positive byte count or null");
assert.ok(live.swapTotal === null || live.swapTotal >= 0, "real swap is a byte count or null");
assert.ok(live.memPressurePct === null || (live.memPressurePct >= 0 && live.memPressurePct <= 100), "real pressure is a percent or null");

// The cadence contract: three beats fit inside the stale window, so one lost beat never reads stale.
assert.ok(HEALTH_BEAT_MS * 3 <= HEALTH_STALE_MS && HEALTH_STALE_MS > HEALTH_BEAT_MS,
  `30s beat must fit 3x in the ${HEALTH_STALE_MS}ms stale window`);

console.log("test-machine-health (payload): all assertions passed");
