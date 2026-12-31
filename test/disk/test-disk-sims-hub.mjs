// #18948 round 3: the janitor's card question is a signed hub request, the way disk-alerts and the
// heartbeat do — every candidate card in ONE ask before the synchronous scan, and again right
// before removing. A private drill hub in enforce mode answers for real: an enrolled key hears
// "done"; a key the hub does not know keeps everything. Fake simctl, temp HOME, loopback only.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDrillHub, stopChild } from "../../bin/drill-seams.mjs";
import { sfetch } from "../../lib/signed-fetch.mjs";
import { generate } from "../../lib/identity.mjs";
import { tofuEnroll } from "../../lib/enroll.mjs";
import { runDisk, scanSimulators, DAY } from "../../lib/disk.mjs";

const NOW = 1_800_000_000_000;
const idle = days => NOW - days * DAY;
const UDID = n => `11111111-2222-4333-8444-5555555555${String(n).padStart(2, "0")}`;
const AGENT_RECORD = { project: "demo", createdByAgent: true, usedByAgent: true };
const agentRow = (n, card, extra = {}) => ({ udid: UDID(n), name: `c44-duo${n}`, seat: "codex-live:demo", card, createdAt: idle(20), lastUsedAt: idle(5), cardDone: true, ...AGENT_RECORD, ...extra });

// A throwaway machine with a real private hub in enforce mode. The owner (human) owns the board;
// the machine key "trantor-disk" is the janitor's signer, written where load() looks for it.
async function drill(t, { devices = [], enrollMachine = true } = {}) {
  const home = mkdtempSync(join(tmpdir(), "disk-hub-"));
  const bus = join(home, ".agent-bus");
  mkdirSync(bus, { recursive: true });
  const prevBus = process.env.AGENT_BUS_DIR;
  process.env.AGENT_BUS_DIR = bus;
  const hub = await startDrillHub(home, bus, "enforce");
  const realFetch = globalThis.fetch;
  let captureAsks = 0;
  globalThis.fetch = (...args) => {
    if (String(args[0]).includes("/capture/status")) captureAsks++;
    return realFetch(...args);
  };
  t.after(async () => {
    await stopChild(hub.child);
    globalThis.fetch = realFetch;
    process.env.AGENT_BUS_DIR = prevBus;
    rmSync(home, { recursive: true, force: true });
  });
  const owner = { ...generate(), name: "drill-owner", kind: "human", createdAt: Date.now() };
  if (!await tofuEnroll(hub.url, owner, "human")) throw new Error("drill owner enrollment failed");
  const machine = { ...generate(), name: "trantor-disk", kind: "agent", createdAt: Date.now() };
  if (enrollMachine && !await tofuEnroll(hub.url, machine, "agent")) throw new Error("drill machine enrollment failed");
  mkdirSync(join(bus, "keys"), { recursive: true });
  writeFileSync(join(bus, "keys", "trantor-disk.json"), JSON.stringify(machine), { mode: 0o600 });
  const asOwner = async (method, path, body) => {
    const response = await sfetch(hub.url + path, {
      method, signal: AbortSignal.timeout(5000),
      ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo", ...body }) }),
    }, owner);
    if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`);
    return response.json();
  };
  await asOwner("POST", "/project", { brief: "disk drill" });
  const card = async (title, status) => (await asOwner("POST", "/task", { title, status })).task.id;
  writeFileSync(join(bus, "config.json"), JSON.stringify({ url: hub.url, hubs: { demo: hub.url } }));
  const devicesDir = join(home, "Library", "Developer", "CoreSimulator", "Devices");
  for (const udid of devices) {
    mkdirSync(join(devicesDir, udid, "data"), { recursive: true });
    writeFileSync(join(devicesDir, udid, "data", "blob.bin"), "x".repeat(4096));
  }
  const writeRegistry = registry => writeFileSync(join(bus, "simulators.json"), JSON.stringify(registry, null, 2));
  const machineKey = () => JSON.parse(fs.readFileSync(join(bus, "keys", "trantor-disk.json"), "utf8"));
  const asMachine = async (method, path, body) => {
    const response = await sfetch(hub.url + path, {
      method, signal: AbortSignal.timeout(5000),
      ...(body && { headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo", ...body }) }),
    }, machineKey());
    if (!response.ok) throw new Error(`${path} → HTTP ${response.status}`);
    return response.json();
  };
  const calls = [];
  const d = {
    fs, home, now: NOW, cwds: () => [], hubUrl: hub.url,
    exec: (file, args) => {
      calls.push([file, ...args]);
      if (file === "xcrun") return { status: 0, stdout: JSON.stringify({ devices: { ios: devices.map(udid => ({ udid, name: `c44-duo${udid.slice(-2)}`, state: "Shutdown", isAvailable: true })) } }) };
      if (file === "lsof") return { status: 1, stdout: "", stderr: "" };
      if (file === "ps") return { status: 0, stdout: "" };
      return { status: 1, stdout: "", stderr: "not here" };
    },
    remove: (p, o) => { calls.push(["rm", p]); fs.rmSync(p, o); },
  };
  return { home, bus, hub, card, calls, d, writeRegistry, asMachine, captureAsks: () => captureAsks };
}

test("round 3.1: a done card answers through the signed ask and the device is deleted", async t => {
  const x = await drill(t, { devices: [UDID(1)] });
  const cardId = await x.card("done card", "done");
  x.writeRegistry({ [UDID(1)]: agentRow(1, cardId) });
  const { results } = await runDisk({ ...x.d, args: ["--clean"] });
  assert.deepEqual(results.map(r => [r.ok, r.type]), [[true, "simulators"]], JSON.stringify(results));
  assert.ok(x.calls.some(c => c.join(" ") === `xcrun simctl delete ${UDID(1)}`), JSON.stringify(x.calls));
});

test("round 3.1: a key the hub does not know cannot license a deletion", async t => {
  const x = await drill(t, { devices: [UDID(2)], enrollMachine: false });
  const cardId = await x.card("done card", "done");
  x.writeRegistry({ [UDID(2)]: agentRow(2, cardId) });
  const { report, results } = await runDisk({ ...x.d, args: ["--clean"] });
  assert.equal(results.length, 0, JSON.stringify(results));
  assert.equal(report.plan.length, 0);
  assert.ok(!x.calls.some(c => c[0] === "xcrun" && c.includes("delete")), JSON.stringify(x.calls));
  assert.match(report.kept.map(k => k.reason).join("\n"), /unanswered/);
});

test("round 3.1: the cards are asked once before the scan and again right before removing", async t => {
  const x = await drill(t, { devices: [UDID(3), UDID(4)] });
  const a = await x.card("done a", "done");
  const b = await x.card("done b", "done");
  x.writeRegistry({ [UDID(3)]: agentRow(3, a), [UDID(4)]: agentRow(4, b) });
  await runDisk({ ...x.d, args: ["--clean"] });
  assert.equal(x.captureAsks(), 2, `one batched ask before the scan, one before removing; saw ${x.captureAsks()}`);
});

test("round 3.1: a card that leaves done between scan and removal keeps the device", async t => {
  const x = await drill(t, { devices: [UDID(5)] });
  const cardId = await x.card("reopened card", "done");
  x.writeRegistry({ [UDID(5)]: agentRow(5, cardId) });
  // The scan itself sees done…
  const scan = scanSimulators({ ...x.d, cardStates: new Map([["demo:" + cardId, "done"]]) });
  assert.deepEqual(scan.plan.map(p => p.id), [UDID(5)]);
  // …then the card reopens, and the removal ask must see it.
  await x.asMachine("POST", "/task/update", { id: cardId, status: "doing" });
  const { results } = await runDisk({ ...x.d, args: ["--clean"] });
  assert.equal(results.length, 0, JSON.stringify(results));
  assert.ok(!x.calls.some(c => c[0] === "xcrun" && c.includes("delete")), JSON.stringify(x.calls));
});

// Round 3, the whole way on temporary folders: a fake simctl, a private hub in enforce mode, and
// five devices — a done card, a card standing in testing with use 3 days ago, a gone seat, an
// orchestrator without a card, and a person's. The listing the test prints is the contract's
// "what went and why".
test("round 3 end-to-end: five devices through the whole way", async t => {
  const x = await drill(t, { devices: [UDID(1), UDID(2), UDID(3), UDID(4), UDID(5)] });
  const doneCard = await x.card("finished", "done");
  const testingCard = await x.card("still being tested", "testing");
  // Device 3's seat ran once; its worktree was removed and no runner is alive.
  mkdirSync(join(x.bus, "seats"), { recursive: true });
  writeFileSync(join(x.bus, "seats", "demo-codex-live.runner.json"), JSON.stringify({ dir: join(x.home, ".agent-bus", "worktrees", "demo", "codex-live") }));
  x.writeRegistry({
    [UDID(1)]: agentRow(1, doneCard),
    [UDID(2)]: agentRow(2, testingCard, { lastUsedAt: idle(3) }),
    [UDID(3)]: agentRow(3, 18999, { cardDone: false, lastUsedAt: idle(10) }),
    [UDID(4)]: { udid: UDID(4), name: "orch duo", project: "demo", seat: "studio-mac:demo", createdByAgent: true, usedByAgent: true, createdAt: idle(40), lastUsedAt: idle(30) },
    [UDID(5)]: { udid: UDID(5), name: "iPhone 15", project: "demo", seat: "sasha@mac", createdByAgent: false, usedByAgent: true, createdAt: idle(40), lastUsedAt: idle(30) },
  });
  const { report, results } = await runDisk({ ...x.d, args: ["--clean"] });
  const deleted = results.filter(r => r.ok).map(r => r.path);
  assert.deepEqual(deleted.sort(), [UDID(1), UDID(3)].sort(), JSON.stringify(results));
  assert.ok(x.calls.some(c => c.join(" ") === `xcrun simctl delete ${UDID(1)}`), JSON.stringify(x.calls));
  assert.ok(x.calls.some(c => c.join(" ") === `xcrun simctl delete ${UDID(3)}`), JSON.stringify(x.calls));
  const keptText = report.kept.map(k => k.reason).join("\n");
  assert.match(keptText, /hub says card \d+ is testing and the device was used within 7 days/);
  assert.ok(keptText.includes(UDID(2)), JSON.stringify(report.kept));
  assert.ok(!x.calls.some(c => c.join(" ") === `xcrun simctl delete ${UDID(2)}`));
  assert.ok(!x.calls.some(c => c.join(" ") === `xcrun simctl delete ${UDID(4)}`));
  assert.ok(!x.calls.some(c => c.join(" ") === `xcrun simctl delete ${UDID(5)}`));
  const reported = Object.fromEntries(report.simulators.reported.map(r => [r.udid, r]));
  assert.equal(reported[UDID(4)].reportOnly, true, "the orchestrator's device is reported only");
  assert.equal(reported[UDID(5)].person, true, "the person's device is reported as person-owned");
  const listing = [
    `DELETED ${UDID(1)} — card ${doneCard} is done, device idle`,
    `KEPT    ${UDID(2)} — hub says card ${testingCard} is testing and the device was used within 7 days`,
    `DELETED ${UDID(3)} — seat gone (worktree removed, no runner); the card did not have to answer`,
    `REPORT  ${UDID(4)} — orchestrator session without a card; reported only, never deleted`,
    `REPORT  ${UDID(5)} — person-owned; reported with its size, never deleted`,
  ];
  console.log(`\nround-3 drill, one whole way on temporary folders:\n${listing.join("\n")}\n`);
  assert.equal(results.filter(r => !r.ok).length, 0, JSON.stringify(results));
});
