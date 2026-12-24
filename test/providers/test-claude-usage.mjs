// #15114: the footer said 0% of Claude's week while 7% was used. An idle session drew its status line again
// with the limits of its last answer, right after the reset, and they were taken for a new reading.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { fetchBalances } from "../../lib/balances.mjs";

const RESET = Date.parse("2026-12-31T00:00:00Z"), MINUTE = 60_000, start = Date.parse("2026-12-24T05:17:00Z");
const recorded = readFileSync(resolve("test/fixtures/claude-usage/week-just-started.json"), "utf8");
const answer = (week, change = {}) => ({ ...JSON.parse(recorded), seven_day: week == null ? null : { ...JSON.parse(recorded).seven_day, utilization: week }, ...change });

function machine(t) {
  const home = mkdtempSync(join(tmpdir(), "claude-usage-")), bus = join(home, ".agent-bus");
  mkdirSync(bus);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const clock = { now: start };
  let reply = null;
  const read = async () => {
    const [row] = await fetchBalances({}, { only: ["claude"], home, now: () => clock.now, random: () => 0,
      claudeOAuthToken: () => "not-a-key", claudeFetch: async () => reply ? Response.json(reply) : new Response("{}", { status: 429 }) });
    return name => row.windows?.find(w => w.name === name);
  };
  const live = (week, at) => writeFileSync(join(bus, "usage-claude-live.json"),
    JSON.stringify({ ts: at, sevenDay: { used_percentage: week, resets_at: RESET / 1000 } }));
  return { home, bus, clock, live, read, poll: next => { reply = next; clock.now += 7 * MINUTE; return read(); } };
}

test("one 0 before the reset is held back, and the last value keeps its age", async t => {
  const m = machine(t);
  assert.equal((await m.poll(answer(8)))("7d").usedPct, 8);
  const at = m.clock.now;
  m.clock.now += 31 * MINUTE;
  m.live(0, m.clock.now);
  for (let i = 0; i < 2; i++) {
    const week = (await m.poll(null))("7d");
    assert.deepEqual([week.usedPct, week.observedAt, week.stale], [8, at, true], "reading the same 0 again confirms nothing");
  }
});

test("a second, later 0 is believed", async t => {
  const m = machine(t);
  m.live(7, start);
  await m.read();
  assert.equal((await m.poll(answer(0)))("7d").usedPct, 7);
  assert.equal((await m.poll(answer(0)))("7d").usedPct, 0);
});

test("a 0 after the known reset is believed at once", async t => {
  const m = machine(t);
  await m.poll(answer(8));
  m.clock.now = RESET;
  const next = answer(0);
  next.seven_day.resets_at = "2027-01-07T00:00:00+00:00";
  assert.equal((await m.poll(next))("7d").usedPct, 0);
});

test("an answer without the week, or with nonsense in it, is no reading", async t => {
  const m = machine(t);
  await m.poll(answer(8));
  const at = m.clock.now;
  for (const bad of [answer(null), answer("soon"), answer(-1), {}]) {
    const week = (await m.poll(bad))("7d");
    assert.deepEqual([week?.usedPct, week?.observedAt], [8, at], JSON.stringify(bad.seven_day));
  }
});

const tick = (home, id, apiMs, limits, url = "http://127.0.0.1:9") => {
  const stamp = join(home, ".agent-bus", `usage-claude-${id}.stamp`);
  // Let the 15 seconds between two posts pass.
  try {
    utimesSync(stamp, new Date(0), new Date(0));
    const state = JSON.parse(readFileSync(stamp, "utf8"));
    writeFileSync(stamp, JSON.stringify({ ...state, postedAt: 0 }));
  } catch {}
  const run = spawnSync("node", ["hooks/statusline.mjs"], { encoding: "utf8", timeout: 20_000,
    input: JSON.stringify({ session_id: id, cost: { total_api_duration_ms: apiMs }, ...(limits && { rate_limits: limits }) }),
    env: drillEnv({ HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: url, RELAY_SESSION: "sl:probe" }) });
  assert.equal(run.status, 0, run.stderr);
};
const week = used => ({ seven_day: { used_percentage: used, resets_at: RESET / 1000 } });

test("an idle session that draws its line again brings no new reading", async t => {
  const { home, bus } = machine(t);
  const hub = await startTestHub({ dir: home });
  t.after(() => hub.stop());
  const local = () => JSON.parse(readFileSync(join(bus, "usage-claude-live.json"), "utf8")).sevenDay.used_percentage;
  const onHub = async () => (await (await fetch(hub.base + "/balances")).json()).entries
    .find(row => row.provider === "claude").windows.find(w => w.name === "7d").usedPct;
  const draw = (...args) => tick(home, ...args, hub.base);
  draw("idle", 0); draw("idle", 900, week(0));
  draw("busy", 0); draw("busy", 500, week(7));
  assert.deepEqual([local(), await onHub()], [7, 7]);
  draw("idle", 900, week(0));
  assert.deepEqual([local(), await onHub()], [7, 7]);
  draw("idle", 900, { ...week(0), five_hour: { used_percentage: 0, resets_at: 1 } });
  assert.deepEqual([local(), await onHub()], [7, 7], "a limit that ran out changes the line without an answer");
  draw("resumed", 4000, week(3));
  assert.deepEqual([local(), await onHub()], [7, 7], "a first tick can't say how old its limits are");
  draw("busy", 800, week(9));
  assert.deepEqual([local(), await onHub()], [9, 9]);
});

test("the hub holds a 0 back too, and an old sender can't confirm it", async t => {
  const hub = await startTestHub();
  t.after(() => hub.stop());
  const now = Date.now();
  const say = async (used, observedAt) => {
    const sevenDay = { used_percentage: used, resets_at: Math.floor(now / 1000) + 86_400 };
    await fetch(hub.base + "/usage/claude", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ observedAt, sevenDay }) });
    return (await (await fetch(hub.base + "/balances")).json()).entries.find(row => row.provider === "claude").windows[0].usedPct;
  };
  assert.equal(await say(7, now - 9000), 7);
  assert.equal(await say(0, now - 8000), 7);
  assert.equal(await say(0), 7);
  assert.equal(await say(3, now - 60_000), 7, "an older reading changes nothing");
  assert.equal(await say(0, now - 7000), 0);
});
