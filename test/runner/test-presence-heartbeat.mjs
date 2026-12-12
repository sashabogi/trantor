#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import * as classify from "../../lib/classify-failure.mjs";
import { redactKeys } from "../../lib/redact.mjs";
import { parseTurnTokens } from "../../lib/turn-policy.mjs";
import { writeTurnState } from "../../lib/turnstate.mjs";
import { withEnvFiles } from "../../lib/project.mjs";
import { machineLabel } from "../../lib/machine-label.mjs";
import { seatSignalPrefix } from "../../lib/seat-signal-guard.mjs";
import { shadowEnv, withSecretExports } from "../../lib/secrets.mjs";
import { afterTurn } from "../../lib/burn-guard.mjs";
import { snapshotBeforeCut } from "../../bin/cut-snapshot.mjs";
import { newContainers, recordContainers } from "../../lib/docker-janitor.mjs";
import * as usage from "../../lib/turn-usage.mjs";
import { runnerAccountIdentity, providerSubject } from "../../lib/dispatcher/accounts.mjs";
import * as fitness from "../../lib/fitness.mjs";

const ROOT = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const source = fs.readFileSync(join(ROOT, "bin/crew-runner.mjs"), "utf8");
const turnSource = source.slice(source.indexOf("async function runTurn("), source.indexOf("\n// What the NEXT state step"))
  .replaceAll("import.meta.dirname", JSON.stringify(join(ROOT, "bin")));
const kimiSource = source.match(/kimi:\s*({ first:[\s\S]*?sid:.*? }),/)[1];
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
  const context = createContext({
    spawnSeat: (shell, options) => context.spawnSync("/bin/bash", ["-c", shell], options),
    CREW_ADAPTER_VERSION: "crew-v3", SEAT_ENV_FILE: "/nonexistent/seat-env/test.env", IN_SEAT_WORKTREE: false,
    ...fs, ...classify, ...usage, ...fitness, join, redactKeys, parseTurnTokens, withEnvFiles, seatSignalPrefix, setTimeout,
    shadowEnv, withSecretExports, resolveSecrets: () => ({}),
    writeTurnState: (agent, proj, patch) => writeTurnState(agent, proj, patch, bus),
    process: { env, execPath: process.execPath },
    homedir: () => work,
    cachedAccountIdentity: runnerAccountIdentity({ harness: "kimi", home: work, env: {} }),
    hostId: () => "Workstation-A",
    gitOut: () => "unchanged-head",
    registerStatus: async (status, extra = {}) => {
      await fetch(`${hub.base}/register`, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ session, project: "presence-drill", status, persona: "kimi", agent: "kimi", llm: "kimi", ...extra }) });
    },
    latestBusEventId: async () => 0,
    busActivitySince: async () => false,
    busMessagesSince: async () => [],
    turnDelivered: () => false,
    listContainers: () => null,
    newContainers, recordContainers, snapshotBeforeCut,
    OC_DB: join(work, "absent-opencode.db"),
    banner: record, log: record, cmuxStatus: record, herdrAgent: record,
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
    telemetry: record,
    spawnSync,
    AGENT: "kimi", PERSONA: "kimi", PROJ: "presence-drill", SESSION: session, HUB: hub.base,
    EFFORT: null, EFFORT_FLAG: { flag: "", text: "" },
    TURN_DIR: repo, ERRF: join(work, "err.txt"), TRANSCRIPT_DIR: work, RUNNER_ID: "drill",
    MODEL: "", STATE_SCHEMA_FILE: "", TURN_MAX_MS: 10000, TURN: 0, sid: "", inFollowUp: true,
    PRESENCE_MS: 150, machineLabel, machineConfig: {}, sessionCard: 13939,
    // #13923: runTurn exports the seat-instance stamp into the turn shell.
    BOOT_TS: Date.now(),
    seatBuildCacheEnv: (env) => env,   // #12270: the shared-cache env is the runner's; identity here
    TURN_CEILING_MS: 0, TURN_EXTEND_MS: 0, TURN_EXTENSIONS_MAX: 0,
    cutChain: [], cardTokens: 0, cardCommits: 0, afterTurn, saveWipLogged: record,
    CAPCFG: { cap: 0 }, capFreshTurn: 0,
    DRIVER: "kimi", effortForTurn: () => ({ flag: "", text: "", changed: false }),
  });
  const labelSource = source.slice(source.indexOf("const MACHINE_LABEL ="), source.indexOf("\n\nfunction gitOut"));
  runInContext(`${labelSource}\nconst cli = ${kimiSource};\n${turnSource}`, context);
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
  const ended = (await (await fetch(`${hub.base}/peers`)).json()).peers.find(row => row.session === session);
  assert.equal(ended.phase, "idle");
  await new Promise(resolve => setTimeout(resolve, 500));
  const later = (await (await fetch(`${hub.base}/peers`)).json()).peers.find(row => row.session === session);
  assert.equal(later.lastSeen, ended.lastSeen, "the heartbeat must stop when the turn ends");
});

test("managed attempts default to a 30s watchdog heartbeat independent of the blocking turn", () => {
  assert.match(source, /PRESENCE_MS = Math\.max\(100, Number\(process\.env\.RUNNER_PRESENCE_MS\) \|\| 30_000\)/);
  assert.match(source, /presence: \{ intervalMs: PRESENCE_MS, payload: presencePayload \}/);
});
