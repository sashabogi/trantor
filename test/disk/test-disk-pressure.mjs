// #18948: under 5% free, starters refuse and say why — the local gate (diskFullRefusal) and the
// run placement gate (the target machine's own disk reading). Injected fs and ssh answers only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { diskFullRefusal, diskFreeInfo, MIN_START_FREE_PCT } from "../../lib/disk.mjs";
import { freeDisk } from "../../lib/run/place.mjs";
import { placeRun } from "../../lib/run/place.mjs";

const GB = 1024 ** 3;
const fsWith = (free, total) => ({ statfsSync: () => ({ bsize: 1, blocks: total, bavail: free, bfree: free }) });

test("diskFullRefusal says why under 5% and stays silent with room or no reading", () => {
  assert.equal(diskFullRefusal({ fs: fsWith(30 * GB, 500 * GB), home: "/home" }), "");
  const refusal = diskFullRefusal({ fs: fsWith(20 * GB, 500 * GB), home: "/home" });
  assert.match(refusal, /4\.0% free/);
  assert.match(refusal, /20\.0 GB of 500\.0 GB/);
  assert.match(refusal, /under 5% free, trantor refuses to start/);
  assert.equal(diskFullRefusal({ fs: { statfsSync: () => { throw new Error("no fs"); } }, home: "/home" }), "");
  assert.equal(MIN_START_FREE_PCT, 5);
  const info = diskFreeInfo({ fs: fsWith(1, 4), home: "/home" });
  assert.equal(info.freePct, 25);
});

test("freeDisk reads the health pair and tolerates the old shapes", () => {
  assert.deepEqual(freeDisk({ diskFree: 10, diskTotal: 200 }), { free: 10, total: 200, pct: 5 });
  assert.equal(freeDisk({ diskFree: 10, diskTotal: 0 }), null);
  assert.equal(freeDisk({}), null);
  assert.equal(freeDisk(undefined), null);
});

function world(health) {
  const config = { seatMachine: "buildbox", machines: { buildbox: { label: "buildbox", name: "Build box", ssh: "box" } } };
  const run = () => ["/runs", "Linux", JSON.stringify({ ok: true, machine: "buildbox", health: { machine: "buildbox", memTotal: 16 * GB, memPressurePct: 50, ...health } })].join("\n");
  return { config, run };
}

test("a run stays here, naming the disk, when the target machine is under 5% free", () => {
  const { config, run } = world({ diskFree: 18 * GB, diskTotal: 500 * GB });
  const place = placeRun({ asked: "", project: "demo", config, run });
  assert.equal(place.here, true);
  assert.match(place.why, /Build box has only 3\.6% disk free, under the 5% floor/);
  // A named machine throws instead of falling back.
  assert.throws(() => placeRun({ asked: "buildbox", project: "demo", config, run }), /Build box cannot be used: Build box has only 3\.6% disk free/);
});

test("a roomy target machine is used", () => {
  const { config, run } = world({ diskFree: 100 * GB, diskTotal: 500 * GB });
  const place = placeRun({ asked: "", project: "demo", config, run });
  assert.equal(place.target.label, "buildbox");
  // No disk reading at all: the floor stays out of the way.
  const blind = world({});
  assert.equal(placeRun({ asked: "", project: "demo", config: blind.config, run: blind.run }).target.label, "buildbox");
});

// #18948 round 2: the 5% refusal binds to the machine the job would RUN on, not the caller's.
test("start refuses a here-run on a full local disk and says why", async () => {
  const { start } = await import("../../bin/run.mjs");
  const result = await start(
    { options: { machine: "here", command: ["echo", "hi"], get: [] }, root: "", cwd: "/tmp", get: [], project: "demo", config: {} },
    { signal: new AbortController().signal, say: () => {}, out: process.stdout },
    { fs: fsWith(20 * GB, 500 * GB), home: "/home" });
  assert.equal(result.exit, 1);
  assert.match(result.error, /disk nearly full: 4\.0% free/);
  assert.match(result.error, /under 5% free, trantor refuses to start/);
});

test("start does not refuse when the job is placed on another machine", async () => {
  const { start } = await import("../../bin/run.mjs");
  const config = { machines: { buildbox: { label: "buildbox", name: "Build box", ssh: "disk-refusal-test.invalid" } } };
  // Local disk is full; the target machine is healthy — the refusal must not fire. ssh to the
  // fake host fails (that is the test's own stub), and the error must not be the disk sentence.
  const run = () => ["/runs", "Linux", JSON.stringify({ ok: true, machine: "buildbox", health: { machine: "buildbox", memTotal: 16 * GB, memPressurePct: 50, diskFree: 100 * GB, diskTotal: 500 * GB } })].join("\n");
  let result;
  try {
    result = await start(
      { options: { machine: "buildbox", command: ["echo", "hi"], get: [] }, root: process.cwd(), cwd: process.cwd(), get: [], project: "demo", config },
      { signal: new AbortController().signal, say: () => {}, out: process.stdout },
      { fs: fsWith(20 * GB, 500 * GB), home: "/home", run });
  } catch (error) {
    result = { error: error.message };
  }
  assert.ok(result.error == null || !/disk nearly full/.test(result.error), JSON.stringify(result));
});

test("start refuses when the full disk is where the job would land", async () => {
  const { start } = await import("../../bin/run.mjs");
  const config = { machines: { buildbox: { label: "buildbox", name: "Build box", ssh: "box" } } };
  // The default machine is under 5% free, so the job falls back here — where the disk is also
  // full: refusal, naming the local disk.
  const run = () => ["/runs", "Linux", JSON.stringify({ ok: true, machine: "buildbox", health: { machine: "buildbox", memTotal: 16 * GB, memPressurePct: 50, diskFree: 18 * GB, diskTotal: 500 * GB } })].join("\n");
  const result = await start(
    { options: { machine: "", command: ["echo", "hi"], get: [] }, root: process.cwd(), cwd: process.cwd(), get: [], project: "demo", config },
    { signal: new AbortController().signal, say: () => {}, out: process.stdout },
    { fs: fsWith(20 * GB, 500 * GB), home: "/home", run });
  assert.equal(result.exit, 1);
  assert.match(result.error || "", /disk nearly full/);
});
