#!/usr/bin/env node
// #14702: the /capacity machine rows over the LIVE payload's real shapes, redacted (values
// rounded, host ids masked, sessions kept by shape): the remotehost beat, presence rows exactly as
// the hub stores them (keyed by session, machine "" on the Mac), balances host names as
// /balances keys them. machinesView is pure, so the fixture is data — no hub is started.
import assert from "node:assert/strict";
import { machinesView } from "../../lib/capacity.mjs";

let passed = 0;
const ok = (condition, name, detail = "") => {
  assert.ok(condition, `${name}${detail ? ` — ${detail}` : ""}`);
  passed++;
  console.log(`  ✓ ${name}`);
};

const GiB = 2 ** 30;
const now = 1796348602195;   // fixed; every age below is an offset from it
const TTL = 6 * 3600e3, ONLINE = 5 * 60e3;

// The remotehost beat, redacted from the live /machines/health mirror row.
const beat = { machine: "remotehost", cpuPct: 13, memUsed: 36.5 * GiB, memTotal: 62.8 * GiB, cores: 16,
  memPressurePct: 58, swapUsed: 0, swapTotal: 0, diskFree: 1397 * GiB, diskTotal: 2014 * GiB,
  ts: now - 200e3, ageMs: 200e3, stale: true };

// Presence rows as the hub stores them: session is the KEY (rows carry no session field), the
// remotehost seats carry their runner label, every Mac-hosted session carries "" — the label
// grammar rejects "Workstation-A" so nothing on the Mac ships a machine at all.
const peers = {
  "Workstation-A:trantor": { machine: "", project: "trantor", kind: "orch", lastSeen: now - 4e3 },
  "claude-3:trantor": { machine: "", project: "trantor", kind: "agent", lastSeen: now - 200e3 },
  "operator@mac": { machine: "", project: "trantor", lastSeen: now - 9e3 },
  "glm-5:trantor": { machine: "remotehost", project: "trantor", kind: "agent", lastSeen: now - 15e3 },
  "kimi-9:trantor": { machine: "remotehost", project: "trantor", kind: "agent", lastSeen: now - 21e3 },
  "codex-8:trantor": { machine: "remotehost", project: "trantor", kind: "agent", lastSeen: now - 28e3 },
  "codex:trantor": { machine: "", project: "trantor", lastSeen: now - 681_000e3 },
};
// Balances host names as /balances keys them (the remotehost host id is masked; the shape is what
// matters: lowercase, no session ever prefixed with it).
const balanceMachines = ["v2202redacted458947", "Workstation-A"];

const rows = machinesView({ beats: [beat], peers, nowMs: now, ttlMs: TTL, onlineMs: ONLINE, balanceMachines });
ok(rows.length === 2, "exactly two machine rows: the Mac and remotehost — no balances-only host row, no pseudo-machine",
  JSON.stringify(rows.map((r) => r.machine)));
const [remotehost, mac] = rows;
ok(mac?.machine === "Workstation-A", "the Mac lists under its host name, beside remotehost");
ok(mac?.heartbeat === false && mac?.stale === true && mac?.cpuPct == null && mac?.memUsed == null
  && mac?.ts == null && mac?.ageMs == null && mac?.diskTotal == null, "the Mac row has no beat: null health, stale");
ok(mac?.seats === 1 && mac?.seatsOnline === 1 && mac?.presenceAgeMs === 4e3,
  "the Mac's unlabeled orchestrator session counts via its host prefix, with the presence age");
ok(remotehost?.machine === "remotehost" && remotehost?.heartbeat === true && remotehost?.seats === 3 && remotehost?.seatsOnline === 3,
  "remotehost keeps counting its three online seats (seats 3/3, not 1/1)");
ok(remotehost?.cpuPct === 13 && remotehost?.cores === 16 && remotehost?.memTotal === 62.8 * GiB, "the beat row's numbers survive the join");
ok(remotehost?.presenceAgeMs === 15e3, "the beat row carries the freshest seat's presence age");
ok(!rows.some((r) => /claude|v2202/.test(r.machine)), "claude-3 (persona prefix) and the masked host id never become rows");

// The composition the label chain will produce once the Mac's config declares a lowercase
// machineLabel ("workstation-a"): claude-3 then carries a label that joins case-insensitively
// with the balances host name — ONE row, seats 2/2, display name unchanged.
const labeled = machinesView({ beats: [beat], nowMs: now, ttlMs: TTL, onlineMs: ONLINE, balanceMachines,
  peers: { ...peers, "claude-3:trantor": { ...peers["claude-3:trantor"], machine: "workstation-a" } } });
const macLabeled = labeled.find((r) => r.machine === "Workstation-A");
ok(labeled.length === 2 && macLabeled?.seats === 2 && macLabeled?.seatsOnline === 2,
  "a lowercase label on the Mac joins the balances host into ONE row with seats 2/2");
ok(macLabeled?.heartbeat === false, "the merged Mac row still has no beat until a runner heartbeat arms");

// #36619 runner fallback (MACHINE_LABEL unset -> hostId().toLowerCase()): a persona-prefixed
// seat reports its host, with NO balances row for that host at all — the reported machine alone
// lists the row (null health, its seats, the age), and the host-prefixed orchestrator session
// joins it because the host is now a machine the hub knows.
const runnerReported = machinesView({ beats: [beat], nowMs: now, ttlMs: TTL, onlineMs: ONLINE,
  balanceMachines: ["v2202redacted458947"],
  peers: { ...peers, "claude-3:trantor": { ...peers["claude-3:trantor"], machine: "workstation-a" } } });
const macReported = runnerReported.find((r) => r.machine === "workstation-a");
ok(runnerReported.length === 2 && macReported?.seats === 2 && macReported?.seatsOnline === 2,
  "a runner-reported machine lists with no balances host, and the host-prefixed session joins it: seats 2/2");
ok(macReported?.heartbeat === false && macReported?.stale === true && macReported?.cpuPct == null
  && macReported?.memUsed == null && macReported?.presenceAgeMs === 4e3,
  "the runner-reported row carries null health and the freshest attributed seat's presence age");

// A machine only the beat registry knows (a beat with no seats at all) still lists with 0/0.
const beatOnly = machinesView({ beats: [{ ...beat, machine: "buildhost" }], peers: {}, nowMs: now, ttlMs: TTL, onlineMs: ONLINE, balanceMachines });
const buildhost = beatOnly.find((r) => r.machine === "buildhost");
ok(buildhost?.heartbeat === true && buildhost?.seats === 0 && buildhost?.seatsOnline === 0 && buildhost?.presenceAgeMs == null,
  "a beat machine with no seats lists 0/0 with a null presence age");

console.log(`\ntest-capacity-fixture: ${passed} passed`);
process.exit(0);
