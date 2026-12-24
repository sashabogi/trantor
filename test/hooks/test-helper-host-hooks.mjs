#!/usr/bin/env node
// #17989: a session that handed over may not lead again, whatever wakes it: hooks, relay lease, restart, wake.
import { scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { ended, eventually } from "../lib/waits.mjs";
import { freePort, startTestHub } from "../lib/test-hub.mjs";
import { asks, calls, helperWorld, launched, LEAD, NEW, OLD, PROJECT, ROOT, turnEnded } from "../lib/helper-world.mjs";
import { helperHostStart } from "../../hooks/lib/helper-note.mjs";
import { signedGet } from "../../hooks/lib/api.mjs";
import { readHost, saveHost } from "../../lib/helper-host.mjs";
import { resolveRecipientDetailed } from "../../bin/wake-nudge.mjs";
import { dutyRecipientResolver } from "../../lib/duty-recipient.mjs";
import { loadOrCreate } from "../../lib/identity.mjs";
import { helpersAtWork } from "../../lib/helper-watch.mjs";
import { originalStillWorking } from "../../bin/baton-close.mjs";
import { switchOrchestrator } from "../../lib/orchestrator-switch.mjs";

scrubIdentityEnv();
let hub, world;
const relays = [];
before(async () => {
  hub = await startTestHub();
  world = await helperWorld({ hub: hub.base });
  world.old.helper("alpha", [asks("go"), calls("Bash", "t1")]);
  world.old.parent([launched("tool-alpha", "alpha"), turnEnded()]);
  // As lead it had begun to read the project's mail, so what comes now is news to it.
  await world.hook("inbox-deliver", OLD, {}, { RELAY_INBOX_POLL_MS: "1" });
  assert.equal((await world.baton()).code, 0, world.log());
});
after(async () => {
  for (const relay of relays) { relay.kill("SIGKILL"); await ended(relay); }
  await world?.close();
  await hub?.stop();
});
const api = async (path, payload) => (await fetch(hub.base + path, payload ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) } : {})).json();
const verdict = result => JSON.parse(result.stdout).hookSpecificOutput?.permissionDecision;
const peer = async () => (await api("/peers")).peers.find(row => row.session === LEAD);

test("its own model may use no tool, its helpers may", async () => {
  const tool = (input) => world.hook("helper-host", OLD, { tool_name: "Bash", ...input });
  assert.equal(verdict(await tool({})), "deny");
  assert.equal(verdict(await tool({ tool_name: "Agent" })), "deny");
  assert.equal(verdict(await tool({ tool_name: "mcp__plugin_trantor_relay__relay_send" })), "deny");
  assert.equal(verdict(await tool({ agent_id: "alpha" })), undefined);
  assert.equal(verdict(await tool({ agent_id: "alpha", tool_name: "mcp__plugin_trantor_relay__relay_task_move" })), undefined);
  assert.equal(verdict(await tool({ agent_id: "alpha", tool_name: "mcp__plugin_trantor_relay__relay_inbox" })), "deny", "the project's mail is the successor's");
  assert.equal((await world.hook("helper-host", NEW, { tool_name: "Bash" })).stdout, "{}", "the successor is not touched");
});

test("the guard is registered for every tool", () => {
  const groups = JSON.parse(readFileSync(join(ROOT, "hooks/hooks.json"), "utf8")).hooks.PreToolUse;
  assert.ok(groups.some(group => group.matcher === "" && group.hooks.some(hook => /hooks\/helper-host\.mjs/.test(hook.command))));
});

test("no mail, no presence as lead, no second handoff, no card", async () => {
  await api("/send", { from: "codex:sample", to: LEAD, text: "please answer", project: PROJECT });
  assert.equal((await world.hook("stop-inbox", OLD)).stdout, "{}");
  assert.equal((await world.hook("inbox-deliver", OLD, {}, { RELAY_INBOX_POLL_MS: "1" })).stdout, "{}");
  const seen = await peer();
  await world.hook("heartbeat", OLD, {});
  await world.hook("await-operator", OLD, { hook_event_name: "Stop" });
  assert.equal((await peer())?.lastSeen, seen?.lastSeen);
  const handoffs = () => readdirSync(join(world.bus, "handoffs")).filter(name => /-\d+\.json$/.test(name)).map(name => readFileSync(join(world.bus, "handoffs", name), "utf8"));
  // A fresh waiting handoff would stop a second one by itself.
  const waiting = readFileSync(world.handoff, "utf8");
  writeFileSync(world.handoff, JSON.stringify({ ...JSON.parse(waiting), consumed: true }));
  const before = handoffs();
  await world.hook("precompact", OLD, { trigger: "auto" });
  assert.deepEqual(handoffs(), before);
  writeFileSync(world.handoff, waiting);
  const prompt = await world.hook("prompt-focus", OLD, { prompt: "Go on with the release and merge everything that is ready" });
  assert.match(prompt.stdout, /only a helper host/);
  assert.equal((await api(`/tasks?project=${PROJECT}`)).tasks.length, 0);
});

test("a compaction or restart of the old session neither claims nor takes the project back", async () => {
  await world.hook("sessionstart", NEW, { source: "startup" });
  assert.equal(world.leads(), NEW);
  const again = await world.hook("sessionstart", OLD, { source: "compact" });
  assert.match(again.stdout, /only a helper host/);
  assert.equal(world.leads(), NEW);
  const saved = readHost(OLD, world.bus);
  saveHost({ ...saved, state: "ended", endedAt: Date.now() }, world.bus);
  assert.match((await world.hook("sessionstart", OLD, { source: "resume" })).stdout, /only a helper host/, "herdr can bring the pane back after a reboot");
  assert.equal(world.leads(), NEW);
  saveHost(saved, world.bus);
});

test("a session herdr brought back is a helper host again, a person's own resume is not", async () => {
  const saved = readHost(OLD, world.bus);
  saveHost({ ...saved, state: "ended", endedAt: 1 }, world.bus);
  process.env.AGENT_BUS_DIR = world.bus;
  assert.equal(helperHostStart(OLD, PROJECT, { orchPane: false, bus: world.bus }), "");
  assert.match(helperHostStart(OLD, PROJECT, { orchPane: true, bus: world.bus, now: 5, ancestor: () => ({ pid: saved.pid, start: saved.start }) }), /helper host/);
  assert.deepEqual([readHost(OLD, world.bus).state, readHost(OLD, world.bus).bornAt], ["hosting", 5]);
  saveHost({ ...saved, watcher: readHost(OLD, world.bus).watcher }, world.bus);
});

test("a wake for the project never goes to the old session", async () => {
  const agents = [OLD, "someone"].map((value, i) => ({ agent: "claude", agent_status: "idle", pane_id: `W1:p${i + 1}`, cwd: world.project, agent_session: { value } }));
  writeFileSync(join(world.bus, "orch-sessions.txt"), `${PROJECT}\t${OLD}\n`);
  const asked = [];
  const found = resolveRecipientDetailed(LEAD, { bus: world.bus, localHost: "testbox", command(cmd, args) {
    asked.push(args.join(" "));
    if (cmd === "herdr" && args[0] === "agent") return JSON.stringify({ result: { agents } });
    if (cmd === "herdr") return JSON.stringify({ result: { process_info: { foreground_processes: [] } } });
    return `${world.claude.pid} 1 claude --session-id ${OLD}\n`;
  } });
  assert.equal(found.ok, false);
  assert.ok(asked.includes("pane process-info --pane W1:p2"), "it looks at the other pane");
  const resolve = dutyRecipientResolver({ localHost: "testbox", bus: world.bus, listAgents: async () => ({ result: { agents: agents.slice(0, 1) } }) });
  assert.equal(await resolve(LEAD), "unknown");
  writeFileSync(join(world.bus, "orch-sessions.txt"), `${PROJECT}\t${NEW}\n`);
});

test("closing an old window and switching agents both respect a silent helper", async () => {
  const work = helpersAtWork(world.old.transcript);
  assert.deepEqual(work.working.map(helper => helper.name), ["alpha"]);
  assert.equal(originalStillWorking({ transcript_path: world.old.transcript }, { quietMs: -1, subWithinMs: -1 }), true);
  const touched = [];
  await assert.rejects(switchOrchestrator({ project: PROJECT, agent: "codex" }, {
    lockDirectory: join(world.bus, "switches"), deadlines: { boundary: 1000 }, now: Date.now, progress: async () => {},
    previous: () => ({ agent: "claude", id: OLD, transcriptPath: world.old.transcript }), helpersAtWork: () => work.working.map(helper => helper.name),
    fence: () => touched.push("fence"), stop: () => touched.push("stop"), writeHandoff: () => touched.push("write"),
  }), /Helpers still work in this session \(alpha\)/);
  assert.deepEqual(touched, []);
});

// Two relay servers with one name, each under its own session process, on a project with a lease.
test("the old relay gives the lease up and does not take it back when the new one goes", async () => {
  process.env.AGENT_BUS_DIR = world.bus;
  const port = await freePort(), policy = join(world.home, "orchestration.json");
  const host = (machine, session, pubkey) => ({ machine, session, pubkey, checkout: world.project, agent: "claude" });
  writeFileSync(policy, JSON.stringify({ projects: { [PROJECT]: { enabled: true, hub: `http://127.0.0.1:${port}`, mode: "ask", concurrency: 1,
    hosts: [host("testbox", LEAD, loadOrCreate(LEAD, "agent").pubkey), host("spare", "spare:sample", "b".repeat(64))] } } }));
  const leased = await startTestHub({ port, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", TRANTOR_ORCHESTRATION_FILE: policy } });
  const parent = join(world.home, "session-process.cjs");
  writeFileSync(parent, `const relay = require("node:child_process").spawn(process.execPath, [process.argv[2]], { stdio: ["pipe", "ignore", "inherit"] });
process.on("SIGTERM", () => { relay.stdin.end(); relay.on("exit", () => process.exit(0)); });`);
  const relay = (extra = {}) => {
    const child = spawn(process.execPath, [parent, join(ROOT, "mcp.mjs")], { cwd: world.project, stdio: ["ignore", "ignore", "inherit"],
      env: { ...world.env, ...world.orchestrator, RELAY_URL: leased.base, RELAY_HEARTBEAT_MS: "200", TRANTOR_ORCHESTRATION_FILE: policy, ...extra } });
    relays.push(child);
    return child;
  };
  const ask = async path => (await signedGet(`${leased.base}${path}`, { session: LEAD, project: PROJECT })).json;
  const lease = () => ask(`/orchestrator/lease?project=${PROJECT}`);
  const held = async () => { const row = await lease(); return row?.state === "held" && row; };
  const gone = async () => (await lease())?.state === "absent";
  process.env.RELAY_URL = leased.base;
  try {
    const old = relay();
    const first = await eventually(held, "the first relay to hold the lease");
    saveHost({ ...readHost(OLD, world.bus), sessionId: "leased", pid: old.pid, start: "", watcher: { pid: process.pid, start: "" }, settled: true }, world.bus);
    await eventually(gone, "the helper host to give the lease up");
    const next = relay();
    const second = await eventually(held, "the successor to hold the lease");
    assert.ok(second.generation > first.generation);
    next.kill("SIGTERM");
    await ended(next);
    await eventually(gone, "the successor's lease to end");

    // A third relay with the same beat counts the time in which the old one could take the lease back.
    relay({ RELAY_SESSION: "clock:sample", TRANTOR_ORCH: "", TRANTOR_ORCHESTRATION_FILE: "" });
    const beats = new Set();
    await eventually(async () => { beats.add((await ask("/peers")).peers.find(row => row.session === "clock:sample")?.lastSeen); return beats.size > 8; }, "eight beats of another relay");
    assert.equal((await lease()).state, "absent");
    assert.equal(old.exitCode, null, "the old relay still runs for its helpers");
  } finally { delete process.env.RELAY_URL; await leased.stop(); }
});
