#!/usr/bin/env node
// #15351: a seat on host B addresses alerts to the current contract's sender, falling back to the
// project's registered orchestrator from /peers (kind orch), never `${hostId()}:${project}`.
import http from "node:http";
import { execSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { spawnRunner, killRunner } from "../lib/runner-process.mjs";
import { contractSender, isAddressablePeer, registeredOrchestrator, resolveOrchestratorTarget } from "../../lib/orchestrator-target.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const SCRATCH = join(ROOT, ".agent-bus-out");
mkdirSync(SCRATCH, { recursive: true });

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`);
  cond ? pass++ : fail++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

console.log("# orchestrator target resolution (#15351)");

console.log("\n## unit rules");
{
  const SEAT = "codex:proj";
  ok("isAddressablePeer rejects self, all, hub:*, and empty",
    !isAddressablePeer("", SEAT)
    && !isAddressablePeer("all", SEAT)
    && !isAddressablePeer(SEAT, SEAT)
    && !isAddressablePeer("hub:duty", SEAT)
    && isAddressablePeer("host-a:proj", SEAT));

  ok("contractSender picks the newest direct contract sender",
    contractSender([
      { id: 1, from: "older:proj", to: SEAT },
      { id: 2, from: "host-a:proj", to: SEAT },
    ], { session: SEAT }) === "host-a:proj");

  ok("contractSender prefers direct messages over newer @mentions",
    contractSender([
      { id: 1, from: "host-a:proj", to: SEAT },
      { id: 2, from: "bystander:proj", to: "all" },
    ], { session: SEAT }) === "host-a:proj");

  ok("contractSender ignores hub:* and self senders",
    contractSender([
      { id: 1, from: "host-a:proj", to: SEAT },
      { id: 2, from: "hub:duty", to: SEAT },
      { id: 3, from: SEAT, to: SEAT },
    ], { session: SEAT }) === "host-a:proj"
    && contractSender([{ id: 4, from: "hub:duty", to: SEAT }], { session: SEAT }) === "");

  ok("registeredOrchestrator picks only kind:orch for the matching project",
    registeredOrchestrator([
      { session: "codex-2:proj", project: "proj", kind: "agent", online: true, lastSeen: 5000 },
      { session: "host-a:other", project: "other", kind: "orch", online: true, lastSeen: 5000 },
      { session: SEAT, project: "proj", kind: "orch", online: true, lastSeen: 5000 },
      { session: "host-a:proj", project: "proj", kind: "orch", online: true, lastSeen: 1000 },
    ], { project: "proj", session: SEAT }) === "host-a:proj");

  ok("registeredOrchestrator prefers online peers, then newest lastSeen",
    registeredOrchestrator([
      { session: "stale:proj", project: "proj", kind: "orch", online: false, lastSeen: 9000 },
      { session: "live-old:proj", project: "proj", kind: "orch", online: true, lastSeen: 1000 },
      { session: "live-new:proj", project: "proj", kind: "orch", online: true, lastSeen: 2000 },
    ], { project: "proj", session: SEAT }) === "live-new:proj");

  let peersCalled = 0;
  const fromContract = await resolveOrchestratorTarget({
    messages: [{ id: 10, from: "host-a:proj", to: SEAT }],
    session: SEAT,
    project: "proj",
    fetchPeers: async () => { peersCalled++; return { peers: [{ session: "other:proj", project: "proj", kind: "orch", online: true }] }; },
  });
  ok("resolveOrchestratorTarget uses contract sender first without needing /peers",
    fromContract === "host-a:proj" && peersCalled === 0, `${fromContract} (peersCalled=${peersCalled})`);

  const fromPeers = await resolveOrchestratorTarget({
    messages: [{ id: 10, from: "hub:duty", to: SEAT }],
    session: SEAT,
    project: "proj",
    fetchPeers: async () => ({ peers: [{ session: "host-a:proj", project: "proj", kind: "orch", online: true, lastSeen: 100 }] }),
  });
  ok("resolveOrchestratorTarget falls back to registered orch from /peers",
    fromPeers === "host-a:proj", fromPeers);

  const absent = await resolveOrchestratorTarget({
    messages: [],
    session: SEAT,
    project: "proj",
    fetchPeers: async () => { throw new Error("hub unreachable"); },
  });
  ok("resolveOrchestratorTarget returns empty when neither exists or /peers throws",
    absent === "", absent);
}

// ---- fake hub shared across runner drills ------------------------------------------------------
const sends = [];
let peersReply = { status: 200, body: { peers: [] } };
let pollQueue = [];
let polls = 0;
let cards = new Map();
const hub = http.createServer((req, res) => {
  let buf = "";
  req.on("data", (c) => (buf += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const P = u.pathname;
    const reply = (o, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(o));
    };
    if (req.method === "POST" && P === "/send") {
      try { sends.push(JSON.parse(buf)); } catch {}
      return reply({ ok: true, id: sends.length });
    }
    if (P === "/peers") return reply(peersReply.body, peersReply.status);
    if (P === "/card") {
      const id = Number(u.searchParams.get("id") || 0);
      return reply({ ok: true, task: cards.get(id) || null, events: [], messages: [] });
    }
    if (P === "/events") return reply({ events: [], cursor: 0, latest: 0 });
    if (P === "/inbox") return reply({ messages: [], cursor: 0 });
    if (P === "/lessons") return reply({ lessons: [] });
    if (P === "/contracts") return reply({ contracts: [] });
    if (P === "/policy") return reply({ links: [], autonomy: { "*": 1 } });
    if (P === "/peer") return reply({ deliveredUpTo: 0 });
    if (P === "/poll") {
      polls++;
      const next = pollQueue.shift();
      if (next) return reply({ messages: next, cursor: Math.max(...next.map((m) => Number(m.id) || 1)) });
      return setTimeout(() => reply({ messages: [], cursor: 0 }), 200);
    }
    return reply({ ok: true });
  });
});
await new Promise((r) => hub.listen(0, "127.0.0.1", r));
const HUB = `http://127.0.0.1:${hub.address().port}`;

const HOST_A = "host-a-mac";
const HOST_B = "host-b-vps";

async function runDrill({
  proj,
  peers = [],
  peersStatus = 200,
  poll = [],
  seedPending = null,
  releaseState = null,
  gitRepo = false,
  cliBody,
  extraEnv = {},
  onPoll = null,
  settled,
  settleMs = 25_000,
  lingerMs = 500,
}) {
  sends.length = 0;
  polls = 0;
  peersReply = { status: peersStatus, body: peersStatus === 200 ? { peers } : { error: "peers unavailable" } };
  pollQueue = poll.slice();
  const work = mkdtempSync(join(SCRATCH, `tt-orch-${proj}-`));
  const HOME = join(work, "home");
  const BUS = join(HOME, ".agent-bus");
  const fakebin = join(work, "bin");
  const targetDir = gitRepo ? join(work, "repo") : work;
  mkdirSync(BUS, { recursive: true });
  mkdirSync(fakebin, { recursive: true });
  if (gitRepo) {
    mkdirSync(targetDir, { recursive: true });
    execSync("git init -q -b main", { cwd: targetDir });
    writeFileSync(join(targetDir, "seed.txt"), "seed\n");
    execSync("git add -A && git -c user.name=d -c user.email=d@d commit -qm init", { cwd: targetDir });
  }
  const CNTF = join(work, "count");
  writeFileSync(join(fakebin, "codex"), `#!/bin/sh
P="$HOME/.agent-bus/turn-codex-${proj}.txt"
CNTF="${CNTF}"
${cliBody}
`, { mode: 0o755 });
  chmodSync(join(fakebin, "codex"), 0o755);
  if (seedPending) writeFileSync(join(BUS, `pending-codex-${proj}.json`), JSON.stringify(seedPending));
  const env = {
    ...drillEnv({ HOME, AGENT_BUS_DIR: BUS, TRANTOR_NO_DESKTOP_NOTIFY: "1", RELAY_HOST_ID: HOST_B }),
    PATH: `${fakebin}:${process.env.PATH}`,
    RELAY_URL: HUB,
    RELAY_AGENT: "codex",
    RELAY_PROJECT: proj,
    CREW_MODEL: "",
    CREW_KICKOFF: "say hi and end your turn",
    TRANTOR_RETRY_MS: "600",
    TRANTOR_PARK_WINDOW_MS: "1500",
    ...extraEnv,
  };
  if (releaseState) env.CREW_RELEASE_STATE = JSON.stringify(releaseState);
  const runner = spawnRunner(["bin/crew-runner.mjs", "codex", targetDir], { cwd: ROOT, stdio: "ignore", env });
  let reached = false;
  try {
    const deadline = Date.now() + settleMs;
    while (!(reached = settled(sends)) && runner.exitCode === null && Date.now() < deadline) {
      if (onPoll) onPoll({ polls, sends, pollQueue });
      await sleep(50);
    }
    if (reached && lingerMs > 0) await sleep(lingerMs);
  } finally {
    killRunner(runner);
    await sleep(150);
    rmSync(work, { recursive: true, force: true });
  }
  return { sends: [...sends], reached, attempts: Number(read(CNTF) || 0) };
}

console.log("\n## drill 1: seat on host B failing, parking, and recovering addresses orchestrator on host A");
{
  const proj = "tt-orch-fail";
  const seat = `codex:${proj}`;
  const orchA = `${HOST_A}:${proj}`;
  const bogusB = `${HOST_B}:${proj}`;
  cards = new Map([[15351, { id: 15351, status: "doing", assignee: seat, updated: Date.now() }]]);
  const r = await runDrill({
    proj,
    gitRepo: true,
    peers: [{ session: orchA, project: proj, kind: "orch", online: true, lastSeen: Date.now() }],
    poll: [[{ id: 10, from: orchA, to: seat, text: "Contract #15351: work card #15351", ts: Date.now() }]],
    cliBody: `
if grep -q "NEW BUS MESSAGE" "$P"; then
  n=$(cat "$CNTF" 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > "$CNTF"
  if [ "$n" -le 2 ]; then
    echo "API Error: 529 overloaded" >&2
    exit 1
  fi
  echo "landed $n" > landed.txt
  git add -A && git -c user.name=d -c user.email=d@d commit -qm "fix #15351"
fi
echo "the seat completed the contract work, verified the test suite, and moved the card to testing."
exit 0
`,
    settled: (list) => list.some((s) => s.to === orchA && s.kind === "alert" && /recovered/.test(s.text || "")),
  });
  ok("drill reached failure, park, and recovery before deadline", r.reached, JSON.stringify(r.sends.map((s) => [s.to, s.kind, String(s.text).slice(0, 60)])));
  ok("host A orchestrator receives direct 'turn FAILED' alert",
    r.sends.some((s) => s.to === orchA && s.kind === "alert" && /turn FAILED/.test(s.text || "")),
    JSON.stringify(r.sends.filter((s) => /FAILED/.test(s.text || ""))));
  ok("host A orchestrator receives direct 'DOWN' alert on second failure",
    r.sends.some((s) => s.to === orchA && s.kind === "alert" && /DOWN/.test(s.text || "")),
    JSON.stringify(r.sends.filter((s) => /DOWN/.test(s.text || ""))));
  ok("host A orchestrator receives direct 'PARKED' notice",
    r.sends.some((s) => s.to === orchA && /PARKED/.test(s.text || "")),
    JSON.stringify(r.sends.filter((s) => /PARKED/.test(s.text || ""))));
  ok("host A orchestrator receives direct 'recovered' alert on unpark",
    r.sends.some((s) => s.to === orchA && s.kind === "alert" && /recovered/.test(s.text || "")),
    JSON.stringify(r.sends.filter((s) => /recovered/.test(s.text || ""))));
  ok("zero messages are ever addressed to host B",
    !r.sends.some((s) => s.to === bogusB),
    JSON.stringify(r.sends.filter((s) => s.to === bogusB)));
}

console.log("\n## drill 2: kickoff failure with no contract falls back to /peers kind:orch on host A");
{
  const proj = "tt-orch-kickoff";
  const orchA = `${HOST_A}:${proj}`;
  const bogusB = `${HOST_B}:${proj}`;
  const otherOrch = `${HOST_A}:other-proj`;
  const r = await runDrill({
    proj,
    peers: [
      { session: `kimi:${proj}`, project: proj, kind: "agent", online: true, lastSeen: Date.now() },
      { session: otherOrch, project: "other-proj", kind: "orch", online: true, lastSeen: Date.now() },
      { session: orchA, project: proj, kind: "orch", online: true, lastSeen: Date.now() },
    ],
    cliBody: `echo "API Error: 529 overloaded" >&2; exit 1`,
    settled: (list) => list.some((s) => s.to === orchA && s.kind === "alert" && /turn FAILED \(kickoff/.test(s.text || "")),
  });
  ok("kickoff failure alerts host A from /peers (kind orch)", r.reached, JSON.stringify(r.sends));
  ok("never sends to host B or another project's orchestrator",
    !r.sends.some((s) => s.to === bogusB || s.to === otherOrch),
    JSON.stringify(r.sends.map((s) => s.to)));
}

console.log("\n## drill 3: no contract and no registered orch sends no direct alert and never invents host B");
{
  const proj = "tt-orch-none";
  const bogusB = `${HOST_B}:${proj}`;
  const r = await runDrill({
    proj,
    peers: [{ session: `kimi:${proj}`, project: proj, kind: "agent", online: true, lastSeen: Date.now() }],
    cliBody: `echo "API Error: 529 overloaded" >&2; exit 1`,
    settled: (list) => list.some((s) => s.to === "all" && /turn FAILED \(kickoff/.test(s.text || "")),
  });
  ok("room status broadcast still fires", r.reached, JSON.stringify(r.sends));
  ok("no direct alert is sent when no contract or orch exists",
    !r.sends.some((s) => s.kind === "alert" || s.to === bogusB),
    JSON.stringify(r.sends.filter((s) => s.kind === "alert" || s.to === bogusB)));
}

console.log("\n## drill 4: contract sender on host A still gets turn FAILED when /peers fails");
{
  const proj = "tt-orch-nopeers";
  const seat = `codex:${proj}`;
  const orchA = `${HOST_A}:${proj}`;
  const bogusB = `${HOST_B}:${proj}`;
  const r = await runDrill({
    proj,
    peersStatus: 500,
    poll: [[{ id: 20, from: orchA, to: seat, text: "Contract #15351: work with peers down", ts: Date.now() }]],
    cliBody: `
if grep -q "NEW BUS MESSAGE" "$P"; then
  echo "API Error: 529 overloaded" >&2
  exit 1
fi
echo "kickoff completed cleanly with substantive output so the seat enters its poll loop."
exit 0
`,
    settled: (list) => list.some((s) => s.to === orchA && s.kind === "alert" && /turn FAILED/.test(s.text || "")),
  });
  ok("host A still receives direct 'turn FAILED' alert even when /peers errors", r.reached, JSON.stringify(r.sends));
  ok("zero messages addressed to host B", !r.sends.some((s) => s.to === bogusB));
}

console.log("\n## drill 5: host A orchestrator cancels a sibling's owed contract; bogus host B cannot");
{
  const proj = "tt-orch-cancel";
  const seat = `codex:${proj}`;
  const orchA = `${HOST_A}:${proj}`;
  const bogusB = `${HOST_B}:${proj}`;
  const now = Date.now();
  cards = new Map([[15352, { id: 15352, status: "doing", assignee: seat, updated: now - 60_000 }]]);
  let droppedBeforeOrchA = false;
  let queuedOrchA = false;
  const r = await runDrill({
    proj,
    peers: [{ session: orchA, project: proj, kind: "orch", online: true, lastSeen: now }],
    seedPending: {
      persona: "codex", agent: "codex", project: proj, ts: now, cursor: 1, bcast: [], seen: [], ask: 0,
      wake: [{ id: 41, from: `sibling:${proj}`, to: seat, text: "Contract #15352: owed work", ts: now - 60_000 }],
    },
    releaseState: {
      cursor: 1, turn: 0, sid: "", sessionCard: 0, retryAt: now + 60_000,
      deliveryFails: 1, noDeliveryRetry: false, askReleased: false, lastTurnAt: now,
      lastTurnStartedAt: now, attempted: [], bootTs: now,
    },
    poll: [
      [{ id: 42, from: bogusB, to: seat, re: 41, text: "cancel: bogus host B", ts: now }],
    ],
    onPoll: ({ polls: p, sends: list, pollQueue: q }) => {
      if (!queuedOrchA && p >= 3) {
        droppedBeforeOrchA = list.some((s) => /dropped \d+ owed contract/.test(s.text || ""));
        queuedOrchA = true;
        q.push([{ id: 43, from: orchA, to: seat, re: 41, text: "cancel: real orch A", ts: Date.now() }]);
      }
    },
    cliBody: `echo "unexpected turn"; exit 0`,
    settled: (list) => list.some((s) => /dropped 1 owed contract.*#41 \(cancelled by its sender\)/.test(s.text || "")),
  });
  ok("bogus host B cancel does not drop the owed contract before host A cancels", !droppedBeforeOrchA);
  ok("host A orchestrator cancels the sibling's owed contract", r.reached, JSON.stringify(r.sends));
  ok("zero messages addressed to host B and no turn spent",
    !r.sends.some((s) => s.to === bogusB) && r.attempts === 0,
    JSON.stringify({ attempts: r.attempts, sends: r.sends }));
}

console.log("\n## drill 6: turnless wake from hub:duty falls back to host A orchestrator from /peers");
{
  const proj = "tt-orch-turnless";
  const seat = `codex:${proj}`;
  const orchA = `${HOST_A}:${proj}`;
  const bogusB = `${HOST_B}:${proj}`;
  const deliveredAt = Date.now() - 1000;
  cards = new Map([[15353, { id: 15353, status: "doing", assignee: seat, updated: deliveredAt }]]);
  const r = await runDrill({
    proj,
    peers: [{ session: orchA, project: proj, kind: "orch", online: true, lastSeen: Date.now() }],
    seedPending: {
      persona: "codex", agent: "codex", project: proj, ts: Date.now(), cursor: 1, bcast: [], seen: [], ask: 0,
      wake: [{ id: 71, from: "hub:duty", to: seat, ts: deliveredAt, deliveredAt, text: "Contract #15353: stuck wake" }],
    },
    releaseState: {
      cursor: 1, turn: 0, sid: "", sessionCard: 0, retryAt: Date.now() + 60_000,
      deliveryFails: 1, noDeliveryRetry: false, askReleased: false, lastTurnAt: Date.now(),
      lastTurnStartedAt: 0, attempted: [], bootTs: Date.now(),
    },
    extraEnv: { RUNNER_TURNLESS_MS: "100" },
    cliBody: `echo "unexpected turn"; exit 0`,
    settled: (list) => list.some((s) => s.kind === "alert" && /alive-but-turnless/.test(s.text || "")),
  });
  const alert = r.sends.find((s) => s.kind === "alert" && /alive-but-turnless/.test(s.text || ""));
  ok("turnless hub:duty wake alerts host A orchestrator from /peers",
    r.reached && alert?.to === orchA,
    JSON.stringify(alert || r.sends));
  ok("zero messages addressed to host B", !r.sends.some((s) => s.to === bogusB));
}

console.log("\n## drill 7: watchdog stall report on host B addresses host A orchestrator, never host B");
{
  const proj = "tt-orch-stall";
  const seat = `codex:${proj}`;
  const orchA = `${HOST_A}:${proj}`;
  const bogusB = `${HOST_B}:${proj}`;
  const r = await runDrill({
    proj,
    peers: [{ session: orchA, project: proj, kind: "orch", online: true, lastSeen: Date.now() }],
    poll: [[{ id: 81, from: orchA, to: seat, text: "Contract #15354: silent turn", ts: Date.now() }]],
    extraEnv: {
      TRANTOR_TURN_WATCHDOG_MS: "1500",
      TRANTOR_TURN_MAX_MS: "15000",
      TRANTOR_TURN_CEILING_MS: "15000",
    },
    cliBody: `
if grep -q "NEW BUS MESSAGE" "$P"; then
  /bin/sleep 30
fi
echo "kickoff completed cleanly with substantive output so the seat enters its poll loop."
exit 0
`,
    settled: (list) => list.some((s) => /turn STALLED/.test(s.text || "")),
  });
  const stall = r.sends.find((s) => /turn STALLED/.test(s.text || ""));
  ok("watchdog stall report addresses host A orchestrator", r.reached && stall?.to === orchA, JSON.stringify(stall || r.sends));
  ok("zero messages addressed to host B", !r.sends.some((s) => s.to === bogusB));
}

hub.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
