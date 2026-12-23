#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInContext } from "node:vm";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { ended } from "../lib/waits.mjs";
import { machineLabel } from "../../lib/machine-label.mjs";
import { runnerAccountIdentity, providerSubject } from "../../lib/dispatcher/accounts.mjs";
import { createRunnerContext, evalRunTurn, KIMI_CLI_SOURCE, RUNNER_SOURCE, RUN_TURN_SOURCE } from "./runner-globals.mjs";

const ROOT = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const outputDir = join(ROOT, ".agent-bus-out");
fs.mkdirSync(outputDir, { recursive: true });

test("a working turn stays online beyond the hub's online window", async t => {
  const work = fs.mkdtempSync(join(outputDir, "presence-heartbeat-"));
  const bus = join(work, ".agent-bus"), bin = join(work, "bin");
  const capture = join(work, "midturn-peer.json");
  const statusCapture = join(work, "midturn-worktree.json");
  const repo = join(work, "repo");
  const session = "kimi:presence-drill";
  fs.mkdirSync(bus);
  fs.mkdirSync(join(work, ".kimi-code", "credentials"), { recursive: true });
  fs.writeFileSync(join(work, ".kimi-code", "credentials", "kimi-code.json"),
    JSON.stringify({ access_token: "fixture-secret", user_id: "fixture-user" }));
  fs.mkdirSync(bin);
  fs.mkdirSync(repo);
  for (const args of [
    ["init", "-b", "seat/kimi"], ["config", "user.email", "seat@example.test"],
    ["config", "user.name", "Seat Test"], ["commit", "--allow-empty", "-m", "initial"],
  ]) {
    const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
  const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
  const hub = await startTestHub({ env: { RELAY_ONLINE_MS: "600", RELAY_PEER_TTL_MS: "10000" } });
  let watchdog;
  t.after(async () => {
    try { watchdog?.kill("SIGKILL"); } catch {}
    await hub.stop();
    fs.rmSync(work, { recursive: true, force: true });
  });
  fs.writeFileSync(join(bin, "kimi"), `#!/bin/sh
echo 'To resume this session: kimi -r presence-drill-session'
node --input-type=module -e '
import { writeFileSync } from "node:fs";
await new Promise(resolve => setTimeout(resolve, 1200));
const response = await fetch(process.env.TRANTOR_TEST_HUB + "/peers");
const body = await response.json();
writeFileSync(process.env.TRANTOR_TEST_CAPTURE, JSON.stringify(body.peers.find(peer => peer.session === process.env.TRANTOR_TEST_SESSION)));
const statusResponse = await fetch(process.env.TRANTOR_TEST_HUB + "/worktree-status?project=presence-drill");
const statuses = await statusResponse.json();
writeFileSync(process.env.TRANTOR_TEST_STATUS_CAPTURE, JSON.stringify(statuses.statuses.find(status => status.seat === "kimi")));
'
echo 'the long turn is still working and its presence must remain online past the hub window'
`, { mode: 0o755 });

  const env = drillEnv({
    HOME: work,
    PATH: `${bin}:${process.env.PATH}`,
    RUNNER_PRESENCE_MS: "150",
    RELAY_URL: hub.base,
    RELAY_SESSION: session,
    RELAY_PROJECT: "presence-drill",
    TRANTOR_TEST_HUB: hub.base,
    TRANTOR_TEST_CAPTURE: capture,
    TRANTOR_TEST_STATUS_CAPTURE: statusCapture,
    TRANTOR_TEST_SESSION: session,
  });
  const logs = [];
  const record = (...args) => logs.push(args.join(" "));
  const context = createRunnerContext({ work, bus, bin, record, proj: "presence-drill", maxMs: 10000 }, {
    process: { env, execPath: process.execPath },
    cachedAccountIdentity: runnerAccountIdentity({ harness: "kimi", home: work, env: {} }),
    registerStatus: async (status, extra = {}) => {
      await fetch(`${hub.base}/register`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ session, project: "presence-drill", status, persona: "kimi", agent: "kimi", llm: "kimi", ...extra }) });
    },
    killWatchdog: () => { try { watchdog?.kill("SIGTERM"); } catch {} },
    spawn: (cmd, args, opts) => {
      const child = spawn(cmd, args, { ...opts, env, stdio: ["ignore", "ignore", "inherit"] });
      if (args[0]?.endsWith("turn-watchdog.mjs")) {
        watchdog = child;
        const stamp = JSON.parse(fs.readFileSync(args[1], "utf8"));
        assert.equal(stamp.presence.payload.adapterVersion, "crew-v3");
        assert.equal(stamp.presence.payload.accountIdentity.subject,
          providerSubject({ provider: "kimi", loginId: "fixture-user" }));
        assert.ok(!JSON.stringify(stamp).includes('fixture-secret'));
      }
      return child;
    },
    SESSION: session,
    HUB: hub.base,
    TURN_DIR: repo,
    PRESENCE_MS: 150,
    machineLabel,
    machineConfig: {},
    sessionCard: 13939,
  });
  const labelSource = RUNNER_SOURCE.slice(RUNNER_SOURCE.indexOf("const MACHINE_LABEL ="), RUNNER_SOURCE.indexOf("\n\nfunction gitOut"));
  evalRunTurn(context, `${labelSource}\nconst cli = ${KIMI_CLI_SOURCE};\n${RUN_TURN_SOURCE}`);
  await runInContext('runTurn("hold a long working turn", true)', context);

  const peer = JSON.parse(fs.readFileSync(capture, "utf8"));
  assert.equal(peer.adapterVersion, "crew-v3");
  assert.equal(peer.online, true, `mid-turn peer must remain online: ${JSON.stringify(peer)}`);
  assert.equal(peer.phase, "working");
  assert.match(peer.status, /^working/);
  const status = JSON.parse(fs.readFileSync(statusCapture, "utf8"));
  assert.equal(status.head, head, "the detached watchdog must report worktree state while spawnSync blocks the runner");
  assert.equal(status.branch, "seat/kimi");
  assert.equal(status.machine, "Workstation-A");
  assert.equal(peer.machine, status.machine, "presence and worktree reports must use the same machine evidence id");
  const atEnd = (await (await fetch(`${hub.base}/peers`)).json()).peers.find(row => row.session === session);
  assert.equal(atEnd.phase, "idle");
  await ended(watchdog);   // it sends the heartbeat
  const later = (await (await fetch(`${hub.base}/peers`)).json()).peers.find(row => row.session === session);
  assert.equal(later.lastSeen, atEnd.lastSeen, "the heartbeat must stop when the turn ends");
});

test("managed attempts default to a 30s watchdog heartbeat independent of the blocking turn", () => {
  assert.match(RUNNER_SOURCE, /PRESENCE_MS = Math\.max\(100, Number\(process\.env\.RUNNER_PRESENCE_MS\) \|\| 30_000\)/);
  assert.match(RUNNER_SOURCE, /presence: \{ intervalMs: PRESENCE_MS, payload: presencePayload \}/);
});
