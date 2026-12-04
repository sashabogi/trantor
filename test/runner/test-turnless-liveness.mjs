#!/usr/bin/env node
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { TURNLESS_AFTER_MS, stampWakeDelivery, turnlessContract } from "../../lib/seat-liveness.mjs";
import { drillEnv } from "../drill-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const outDir = join(ROOT, ".agent-bus-out");
mkdirSync(outDir, { recursive: true });
let passed = 0;
const ok = (condition, name, detail = "") => {
  if (!condition) console.error(detail);
  assert.ok(condition, name);
  passed++;
  console.log(`  ✓ ${name}`);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

console.log("# turnless contract classification");
{
  const nowMs = 2_000_000_000_000;
  const session = "kimi-9:trantor";
  const deliveredAt = nowMs - TURNLESS_AFTER_MS - 1;
  const message = { id: 71, from: "host:trantor", to: session, ts: deliveredAt, deliveredAt, text: "Contract #14669: check liveness" };
  const input = { messages: [message], session, nowMs };
  ok(turnlessContract(input)?.card === 14669, "a delivered direct contract older than five minutes is faulty");
  ok(turnlessContract({ ...input, nowMs: deliveredAt + TURNLESS_AFTER_MS }) === null, "exactly five minutes does not cross the threshold");
  ok(turnlessContract({ ...input, activeTurn: true }) === null, "an active turn is not turnless");
  ok(turnlessContract({ ...input, lastTurnStartedAt: nowMs - TURNLESS_AFTER_MS }) === null, "a turn start exactly five minutes old still defers the fault");
  ok(turnlessContract({ ...input, lastTurnStartedAt: deliveredAt })?.wakeId === 71, "an unrelated old turn does not suppress the fault forever");
  ok(turnlessContract({ ...input, awaitingAsk: true }) === null, "asked work is exempt");
  ok(turnlessContract({ ...input, parked: true }) === null, "parked work is exempt");
  ok(turnlessContract({ ...input, pausedCards: [14669] }) === null, "a card-budget pause is exempt");
  ok(turnlessContract({ ...input, cardStatuses: { 14669: "blocked" } }) === null, "blocked work is exempt");
  ok(turnlessContract({ ...input, cardStatuses: { 14669: "doing" } })?.wakeId === 71, "doing work remains runnable");
  ok(turnlessContract({ ...input, messages: [{ ...message, to: "all" }] }) === null, "a broadcast is not an assigned contract");
  ok(turnlessContract({ ...input, messages: [{ ...message, wake: false }] }) === null, "FYI context is not runnable work");
  const unstamped = { ...message, deliveredAt: undefined };
  stampWakeDelivery([unstamped], nowMs);
  ok(unstamped.deliveredAt === nowMs && turnlessContract({ ...input, messages: [unstamped] }) === null,
    "delivery is stamped when observed, not backdated to message creation");
}

async function runnerDrill({ cardStatus, failAlert = false }) {
  const work = mkdtempSync(join(outDir, "turnless-liveness-"));
  const home = join(work, "home");
  const fakebin = join(work, "bin");
  const project = `tt-turnless-${cardStatus}-${failAlert ? "failed" : "sent"}`;
  const session = `kimi:${project}`;
  const cliCalled = join(work, "cli-called");
  const sends = [];
  const registers = [];
  const taskUpdates = [];
  mkdirSync(fakebin, { recursive: true });
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  writeFileSync(join(fakebin, "kimi"), `#!/bin/sh\necho called > "${cliCalled}"\necho unexpected model turn\n`, { mode: 0o755 });
  chmodSync(join(fakebin, "kimi"), 0o755);
  const hub = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const path = new URL(req.url, "http://x").pathname;
      const payload = body ? JSON.parse(body) : null;
      const reply = (value, status = 200) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(value));
      };
      if (req.method === "POST" && path === "/send") {
        sends.push(payload);
        if (failAlert && payload.kind === "alert") return reply({ ok: false, error: "injected alert failure" }, 503);
        return reply({ ok: true, id: sends.length });
      }
      if (req.method === "POST" && path === "/register") { registers.push(payload); return reply({ ok: true }); }
      if (req.method === "POST" && path === "/task/update") { taskUpdates.push(payload); return reply({ ok: true }); }
      if (path === "/card") return reply({ id: 14669, task: { id: 14669, status: cardStatus, log: [] } });
      if (path === "/poll") return reply({ messages: [], cursor: 1 });
      if (path === "/lessons") return reply({ lessons: [] });
      if (path === "/contracts") return reply({ contracts: [] });
      return reply({ ok: true, peers: [], messages: [], cursor: 1 });
    });
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  const deliveredAt = Date.now() - 1000;
  const pending = {
    persona: "kimi", agent: "kimi", project, ts: Date.now(), seen: [], bcast: [], ask: 0,
    wake: [{ id: 71, from: `host:${project}`, to: session, ts: deliveredAt, deliveredAt, text: "Contract #14669: exercise turnless liveness" }],
  };
  writeFileSync(join(home, ".agent-bus", `pending-kimi-${project}.json`), JSON.stringify(pending));
  const release = {
    cursor: 1, turn: 0, sid: "", sessionCard: 0, retryAt: Date.now() + 60_000,
    deliveryFails: 1, noDeliveryRetry: false, askReleased: false, lastTurnAt: Date.now(),
    lastTurnStartedAt: 0, attempted: [], bootTs: Date.now(),
  };
  const base = `http://127.0.0.1:${hub.address().port}`;
  const runner = spawn(process.execPath, [join(ROOT, "bin", "crew-runner.mjs"), "kimi", work], {
    cwd: ROOT,
    env: { ...drillEnv({ HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus") }), PATH: `${fakebin}:${process.env.PATH}`, RELAY_URL: base,
      RELAY_AGENT: "kimi", RELAY_PROJECT: project, CREW_MODEL: "", RUNNER_TURNLESS_MS: "100",
      CREW_RELEASE_STATE: JSON.stringify(release) },
    stdio: "ignore",
  });
  try {
    const deadline = Date.now() + 8000;
    const wanted = () => failAlert
      ? taskUpdates.some(update => /alert delivery FAILED/i.test(update.note || ""))
      : sends.some(message => message.kind === "alert");
    if (cardStatus !== "blocked") {
      while (!wanted() && Date.now() < deadline) await sleep(50);
    } else {
      await sleep(500);
    }
    const alerts = sends.filter(message => message.kind === "alert");
    if (cardStatus === "blocked") {
      ok(alerts.length === 0 && taskUpdates.length === 0, "the real runner stays quiet for blocked work", JSON.stringify({ alerts, taskUpdates }));
    } else if (failAlert) {
      ok(alerts.length === 1 && taskUpdates.some(update => /alert delivery FAILED/i.test(update.note || "")),
        "a failed alert leaves a card-note incident", JSON.stringify({ alerts, taskUpdates }));
      const state = JSON.parse(readFileSync(join(home, ".agent-bus", `turnstate-kimi-${project}.json`), "utf8"));
      ok(state.fault === "alive-but-turnless" && state.alertDelivery === "failed" && state.turnless?.wakeId === 71,
        "failed delivery remains visible in local turn state", JSON.stringify(state));
      ok(registers.some(row => /alive-but-turnless/.test(row.status || "")), "failed delivery also remains visible in presence status");
    } else {
      ok(alerts.length === 1 && /wake #71 card #14669/.test(alerts[0].text) && /runner pid \d+/.test(alerts[0].text),
        "the real runner alerts with wake and process evidence", JSON.stringify(alerts));
      const state = JSON.parse(readFileSync(join(home, ".agent-bus", `turnstate-kimi-${project}.json`), "utf8"));
      ok(state.fault === "alive-but-turnless" && state.alertDelivery === "delivered", "successful delivery records the same local incident");
    }
    ok(!existsSync(cliCalled), `no model turn starts during the ${cardStatus}${failAlert ? " failed-alert" : ""} drill`);
  } finally {
    runner.kill("SIGKILL");
    await new Promise(resolve => runner.once("exit", resolve));
    await new Promise(resolve => hub.close(resolve));
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("# real runner liveness drills");
await runnerDrill({ cardStatus: "doing" });
await runnerDrill({ cardStatus: "blocked" });
await runnerDrill({ cardStatus: "doing", failAlert: true });
console.log(`\nturnless-liveness: ${passed} passed`);
