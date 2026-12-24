#!/usr/bin/env node
// #17989: host and successor are processes. A session id is a label that /clear, /resume and a compaction may change.
import { scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ended, eventually } from "../lib/waits.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { asks, calls, helperWorld, launched, NEW, OLD, ROOT, says, sessionFiles, turnEnded } from "../lib/helper-world.mjs";
import { readHost } from "../../lib/helper-host.mjs";

scrubIdentityEnv();
let hub, world;
afterEach(async () => { await world?.close(); await hub?.stop(); world = hub = null; });

async function handedOver(state, options = {}) {
  hub = await startTestHub();
  world = await helperWorld({ hub: hub.base, takeoverMs: state === "returned" ? 1000 : 60_000, ...options });
  const alpha = world.old.helper("alpha", [asks("go"), calls("Bash", "t1")]);
  world.old.parent([launched("tool-alpha", "alpha"), turnEnded()]);
  assert.equal((await world.baton()).code, 0, world.log());
  if (state === "hosting") await world.hook("sessionstart", NEW, { source: "startup" });
  await reaches(state);
  if (state === "returned") await eventually(() => world.orchPane() === "W1:p1", "the row to name the old pane again");
  return alpha;
}
const stateNow = () => readHost(OLD, world.bus)?.state;
const reaches = state => eventually(() => stateNow() === state && (state !== "hosting" || readHost(OLD, world.bus).settled), `the host to be ${state}`);
const guard = async (sid, pid) => /deny/.test((await world.hook("helper-host", sid, { tool_name: "Bash" }, { CLAUDE_PID: String(pid) })).stdout);
// While it waits, the watcher asks herdr about the successor's pane at every look.
const looks = () => world.read("herdr.log").split("\n").filter(line => line.includes("process-info") && line.includes("W1:p2")).length;
const nextLooks = async () => { const before = looks(); await eventually(() => looks() >= before + 3, "three more looks of the watcher"); };

const CHANGES = [["clear", "cleared"], ["resume", "resumed"], ["compact", OLD]];

for (const [source, sid] of CHANGES) {
  test(`${source} in the host while it hosts: still the host, no lead, no tools`, async () => {
    await handedOver("hosting");
    const said = await world.hook("sessionstart", sid, { source }, { CLAUDE_PID: String(world.claude.pid) });
    assert.match(said.stdout, /only a helper host/);
    assert.equal(world.leads(), NEW);
    assert.equal(await guard(sid, world.claude.pid), true);
    assert.equal(world.orchPane(), "W1:p2");
  });

  test(`${source} in the old session after it got its lead back: it leads on and is never ended`, async () => {
    const alpha = await handedOver("returned");
    await world.hook("sessionstart", sid, { source }, { CLAUDE_PID: String(world.claude.pid) });
    await nextLooks();
    assert.equal(stateNow(), "returned");
    assert.equal(world.orchPane(), "W1:p1");
    assert.equal(await guard(sid, world.claude.pid), false);
    alpha.add(says("done"));
    await nextLooks();
    assert.equal(world.running(), true);
    assert.equal(world.herdr()["W1:p1"].name, "orchestrator · sample");
  });

  test(`${source} in the successor: it stays the leader, the host stays the host`, async () => {
    const alpha = await handedOver("hosting");
    const successor = world.processOf(NEW), name = sid === OLD ? NEW : sid;
    const said = await world.hook("sessionstart", name, { source }, { CLAUDE_PID: String(successor) });
    assert.doesNotMatch(said.stdout, /only a helper host/);
    assert.equal(world.leads(), name);
    assert.equal(await guard(name, successor), false);
    assert.equal(await guard(OLD, world.claude.pid), true);
    alpha.add(says("done"));
    assert.equal(await ended(world.claude), 0);
    process.kill(successor, 0);
    await reaches("ended");
  });

  test(`${source} after the host ended: a session that shares its id is a normal one`, async () => {
    const alpha = await handedOver("hosting");
    alpha.add(says("done"));
    await ended(world.claude);
    await reaches("ended");
    const successor = world.processOf(NEW);
    assert.doesNotMatch((await world.hook("sessionstart", OLD, { source }, { CLAUDE_PID: String(successor) })).stdout, /only a helper host/);
    assert.equal(await guard(OLD, successor), false);
  });
}

test("a row written back by another command does not make the host's pane the leader's again", async () => {
  await handedOver("hosting");
  await eventually(() => world.orchPane() === "W1:p2", "the successor's row");
  writeFileSync(join(world.bus, "crew-windows.txt"), "sample\therdrws\t__ws__\tW1\nsample\torch\t__orch__\tW1:p1\n");
  await eventually(() => world.orchPane() === "W1:p2", "the row to be put right");
});

test("a different process in another pane is no successor, whatever id it leads with", async () => {
  await handedOver("returned");
  const stranger = spawn(join(world.home, "bin", "claude"), [], { env: { ...world.env, FAKE_QUIET: "1" }, stdio: ["ignore", "pipe", "inherit"] });
  try {
    await new Promise(resolve => stranger.stdout.once("data", resolve));
    await world.hook("sessionstart", "elsewhere", { source: "startup" }, { CLAUDE_PID: String(stranger.pid) });
    await nextLooks();
    assert.equal(stateNow(), "returned");
    assert.equal(world.orchPane(), "W1:p1");
  } finally { stranger.kill("SIGKILL"); await ended(stranger); }
});

test("a second, plain handoff right after a return leaves the new leader's pane alone, however slow the watcher looks", async () => {
  const alpha = await handedOver("returned", { pollMs: 5000 });
  alpha.add(says("done"));
  await eventually(async () => (await world.baton()).code === 0, "the plain handoff");
  await ended(world.claude);
  await world.hook("sessionstart", NEW, { source: "startup" });
  await eventually(() => !existsSync(join(world.bus, "helper-hosts")), "the old marker to go");
  assert.equal(world.orchPane(), "W1:p1");
  assert.equal(world.herdr()["W1:p1"].name, "orchestrator · sample");
  process.kill(world.processOf(NEW), 0);
});

test("the handoff script killed while it opens: the old session is not left muted", async () => {
  world = await helperWorld({ takeoverMs: 1000 });
  world.old.helper("alpha", [asks("go"), calls("Bash", "t1")]);
  world.old.parent([turnEnded()]);
  const mark = join(world.home, "opening");
  const script = spawn(process.execPath, [join(ROOT, "bin/baton-pane.mjs"), "--project", world.project, "--handoff", world.handoff],
    { env: { ...world.env, TRANTOR_BATON_REOPEN: `touch ${mark}; exec sleep 60` }, stdio: "ignore", detached: true });
  await eventually(() => existsSync(mark), "the handoff to be opening");
  process.kill(-script.pid, "SIGKILL");
  await ended(script);
  await eventually(async () => !await guard(OLD, world.claude.pid), "the old session to have its tools back");
  await reaches("returned");
});

test("helpers started before a /clear still count at the next handoff", async () => {
  world = await helperWorld();
  world.old.helper("alpha", [asks("go"), calls("Bash", "t1")]);
  world.old.parent([launched("tool-alpha", "alpha"), turnEnded()]);
  await world.hook("sessionstart", OLD, { source: "startup" });
  await world.hook("sessionstart", "cleared", { source: "clear" }, { CLAUDE_PID: String(world.claude.pid) });
  sessionFiles(world.folder, "cleared").parent([turnEnded()]);
  writeFileSync(join(world.home, ".claude", "sessions", `${world.claude.pid}.json`), JSON.stringify({ pid: world.claude.pid, sessionId: "cleared" }));
  assert.equal((await world.baton()).code, 0, world.log());
  assert.equal(world.running(), true, "the helper lives in this process, whatever the session is called now");
});
