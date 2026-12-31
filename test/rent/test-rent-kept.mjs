// #19230: what the hub answered about a rental outlives a kill right after, or a machine could run that nobody counts.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestHub } from "../lib/test-hub.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const FAULTS = fileURLToPath(new URL("../lib/hub-faults.mjs", import.meta.url));

async function world(t) {
  const dir = mkdtempSync(join(tmpdir(), "tt-rent-kept-")), fault = join(dir, "fault");
  const env = { HUB_FAULT: fault, NODE_OPTIONS: `--import ${FAULTS}`, RELAY_PERSIST_RETRY_BASE_MS: "50" };
  const w = { fault: word => writeFileSync(fault, word) };
  w.start = async () => { w.hub = await startTestHub({ dir, env }); };
  w.killed = async () => { w.hub.proc.kill("SIGKILL"); await ended(w.hub.proc); await w.start(); };
  w.post = async (path, body) => {
    const answer = await fetch(w.hub.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "alpha", by: "lead:alpha", ...body }) });
    return { status: answer.status, ...await answer.json() };
  };
  w.view = async () => (await fetch(`${w.hub.base}/rentals?project=alpha`)).json();
  t.after(async () => { await w.hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  w.fault("");
  await w.start();
  await w.post("/register", { session: "lead:alpha", kind: "orch" });
  w.card = (await w.post("/task", { title: "hair" })).task.id;
  w.rent = () => w.post("/rentals/start", { card: w.card, gpu: "RTX 5090", provider: "RunPod", priceHour: 1.4, maxMs: 3_600_000 });
  w.limit = () => w.post("/rentals/limit", { day: 5, note: "Yes, up to $5 a day" });
  return w;
}

test("limit, start, wish and end are still there after the hub was killed right after its answer", { timeout: 90_000 }, async t => {
  const w = await world(t);
  assert.equal((await w.limit()).status, 200);
  await w.killed();
  assert.equal((await w.view()).limit?.day, 5, "the limit");
  const { rental } = await w.rent();
  await w.killed();
  assert.equal((await w.view()).rentals[0]?.id, rental.id, "the start");
  await w.post("/rentals/stop", { id: rental.id });
  await w.killed();
  assert.equal((await w.view()).rentals[0].stopAsked?.by, "lead:alpha", "the wish");
  await w.post("/rentals/end", { id: rental.id, why: "the job is done" });
  await w.killed();
  assert.equal((await w.view()).rentals[0].confirmed, true, "the end");
});

test("a start that cannot be stored is refused and leaves nothing behind, and an end is kept until it can be", { timeout: 60_000 }, async t => {
  const w = await world(t);
  await w.limit();
  const { rental } = await w.rent();
  w.fault("fail-saves");
  const refused = await w.rent();
  assert.equal(refused.status, 503);
  assert.match(refused.error, /could not save this start, so nothing is rented/);
  assert.equal(refused.rental, undefined);
  assert.deepEqual((await w.view()).rentals.map(row => row.id), [rental.id]);
  assert.equal((await w.post("/rentals/end", { id: rental.id, why: "the job is done" })).status, 503);
  w.fault("");
  await eventually(async () => (await w.post("/rentals/end", { id: rental.id, why: "the job is done" })).status === 200, "the same end to be stored");
  await w.killed();
  assert.deepEqual((await w.view()).rentals.map(row => [row.id, row.confirmed]), [[rental.id, true]]);
});
