#!/usr/bin/env node
// #17989: a pane handoff while helpers work. The old process lives on as their host, the successor opens beside it.
import { scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ended, eventually } from "../lib/waits.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { asks, calls, helperWorld, launched, LEAD, NEW, OLD, PROJECT, says, turnEnded } from "../lib/helper-world.mjs";

scrubIdentityEnv();
let hub, world;
afterEach(async () => { await world?.close(); await hub?.stop(); world = hub = null; });

const mail = async () => (await (await fetch(`${hub.base}/inbox?session=${encodeURIComponent(LEAD)}&since=0&peek=1`)).json()).messages
  .filter(message => message.from === `testbox-helpers:${PROJECT}`);
const longAgo = () => Date.now() - 20 * 60_000;

// One helper sits in a tool call and its file has not changed for 20 minutes.
async function handedOver() {
  hub = await startTestHub();
  world = await helperWorld({ hub: hub.base });
  const alpha = world.old.helper("alpha", [asks("go"), calls("Bash", "t1", { command: "make" })], { worktreePath: "/work/alpha" });
  alpha.age(20 * 60_000);
  world.old.parent([launched("tool-alpha", "alpha"), turnEnded()]);
  const ran = await world.baton();
  return { alpha, ran };
}
const successorStarts = () => world.hook("sessionstart", NEW, { source: "startup" });

test("with a helper in a long silent tool call the old process stays and the successor opens beside it", async () => {
  const { ran } = await handedOver();
  assert.equal(world.running(), true, "the old session must not be ended\n" + world.log());
  assert.equal(existsSync(join(world.home, "asked-to-leave")), false);
  assert.equal(ran.code, 0, world.log());
  const panes = world.herdr();
  assert.equal(world.orchPane(), "W1:p2", "the project's orchestrator pane is the new one");
  assert.equal(panes["W1:p1"].name, "helper host · sample");
  assert.equal(panes["W1:p2"].name, "orchestrator · sample");
  assert.doesNotMatch(panes["W1:p2"].command, new RegExp(OLD), "the successor is a new session");
  assert.deepEqual(world.prompts.map(prompt => prompt.target), ["W1:p2"], "the kickoff goes to the successor");
});

test("the successor is told which helpers still run, gets the report by bus, and then the old session leaves", async () => {
  const { alpha } = await handedOver();
  const start = await successorStarts();
  assert.equal(world.leads(), NEW);
  const context = JSON.parse(start.stdout).hookSpecificOutput.additionalContext;
  assert.match(context, /still running/);
  assert.match(context, /Do not start them again/);
  assert.match(context, /alpha \(Task of alpha\): STILL WORKING/);
  assert.match(context, /\/work\/alpha/);

  await eventually(async () => (await (await fetch(`${hub.base}/peers?project=${PROJECT}`)).json()).peers
    .some(peer => peer.session === `testbox-helpers:${PROJECT}` && /holding 1 helper/.test(peer.status)), "the helper host to show itself on the bus");
  assert.equal(world.running(), true);
  assert.equal((await mail()).length, 0);

  alpha.add(says("All 12 checks pass. Commit abc123."));
  const [message] = await eventually(async () => { const got = await mail(); return got.length && got; }, "the helper's report on the bus");
  assert.match(message.text, /Helper alpha/);
  assert.match(message.text, /All 12 checks pass\. Commit abc123\./);
  assert.match(message.text, /\/work\/alpha/);
  assert.ok(message.text.includes(alpha.file));

  assert.equal(await ended(world.claude), 0, "asked to leave, not killed");
  assert.equal(existsSync(join(world.home, "asked-to-leave")), true);
  await eventually(() => !world.herdr()["W1:p1"], "the old pane to close");
  assert.ok(world.herdr()["W1:p2"], "the successor's pane stays");
  assert.equal((await mail()).length, 1, "one report, once");
});

test("when the old process dies the successor hears which helper stopped and where its work is", async () => {
  const { alpha } = await handedOver();
  await successorStarts();
  world.claude.kill("SIGKILL");
  const [message] = await eventually(async () => { const got = await mail(); return got.length && got; }, "word of the stopped helper");
  assert.match(message.text, /process is gone/);
  assert.match(message.text, /alpha/);
  assert.match(message.text, /\/work\/alpha/);
  assert.ok(message.text.includes(alpha.file));
});

test("when no successor opens, the old session leads again and nothing is ended", async () => {
  world = await helperWorld();
  world.old.helper("alpha", [asks("go"), calls("Bash", "t1")]);
  world.old.parent([turnEnded()]);
  const ran = await world.baton([], { extra: { TRANTOR_BATON_REOPEN: "exit 7" } });
  assert.equal(ran.code, 1);
  assert.equal(world.running(), true);
  assert.equal(world.orchPane(), "W1:p1");
  assert.equal(world.herdr()["W1:p1"].name, "orchestrator · sample");
  assert.equal((await world.hook("helper-host", OLD, { tool_name: "Bash" })).stdout, "{}", "its tools are its own again");
});

test("with every helper done the pane is replaced in place as before", async () => {
  world = await helperWorld();
  world.old.helper("alpha", [asks("go", longAgo()), says("done", longAgo())]);
  world.old.parent([turnEnded()]);
  const ran = await world.baton();
  assert.equal(ran.code, 0, world.log());
  assert.equal(await ended(world.claude), 0);
  assert.equal(world.orchPane(), "W1:p1");
  assert.deepEqual(Object.keys(world.herdr()), ["W1:p1"]);
});

test("a helper cut off by an earlier restart of the session is not at work", async () => {
  world = await helperWorld();
  world.old.helper("alpha", [asks("go", longAgo()), calls("Bash", "t1", {}, longAgo())]);
  world.old.parent([launched("tool-alpha", "alpha", longAgo()), turnEnded()]);
  assert.equal((await world.baton()).code, 0, world.log());
  assert.equal(await ended(world.claude), 0);
  assert.equal(world.orchPane(), "W1:p1");
});

test("when nothing on disk says whether helpers work, nothing is ended", async () => {
  world = await helperWorld();
  const ran = await world.baton();
  assert.equal(ran.code, 1);
  assert.equal(world.running(), true);
  assert.match(world.log(), /cannot tell whether helpers work/);
});

test("the app's question is answered without touching a session that has no helpers at work", async () => {
  world = await helperWorld();
  world.old.parent([calls("mcp__relay__relay_wait", "t1")]);
  const ran = await world.run("bin/baton.mjs", ["--beside-helpers"]);
  assert.match(ran.stdout, /helpers none/);
  assert.equal(world.running(), true);
  assert.deepEqual(Object.keys(world.herdr()), ["W1:p1"]);
});
