import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestHub } from "./test-hub.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
let hub;
before(async () => { hub = await startTestHub({ ticks: true, env: { RELAY_OVERSEER_TICK_MS: "1" } }); });
after(() => hub.stop());
const lastTick = async () => (await (await fetch(hub.base + "/overseer/status")).json()).lastTickTs;

test("the timed work waits until the test asks, and is done when the ask resolves", async () => {
  assert.equal(await lastTick(), 0);
  await hub.tick("overseerTick");
  assert.ok(await lastTick() > 0);
});
test("the hub's clock moves ahead with the ask", async () => {
  await hub.later(3_600_000);
  await hub.tick("overseerTick", { later: 3_600_000 });
  assert.equal(hub.ahead, 7_200_000);
  assert.ok(await lastTick() >= Date.now() + 7_100_000);
});
test("every kind of timed work can be asked for, and an unknown one is refused", async () => {
  for (const name of ["overseerTick", "dutyTick", "reapStaleCards", "reapAbandonedContracts", "prunePeers",
    "sweepPresence", "handoffTick", "captureTick", "promptSweep", "persist"]) await hub.tick(name);
  await assert.rejects(hub.tick("nap"), /no timed work called nap; it has .*dutyTick/);
});
test("a hub started the normal way has no such door", async () => {
  const plain = await startTestHub();
  try { assert.equal(plain.tick, undefined); assert.equal(plain.proc.channel, undefined); } finally { await plain.stop(); }
  const { files } = JSON.parse(readFileSync(root + "package.json", "utf8"));
  assert.ok(files.every(path => !path.startsWith("test")), "the package ships no test files");
  const shipped = ["hub.mjs", ...readdirSync(root + "hub", { recursive: true }).filter(name => name.endsWith(".mjs")).map(name => "hub/" + name)];
  for (const path of shipped) assert.doesNotMatch(readFileSync(root + path, "utf8"), /hub-ticks|CLOCK_AHEAD|process\.on\("message"/, path);
});
