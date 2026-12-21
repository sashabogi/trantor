import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { drillEnv } from "../drill-env.mjs";
import { orchestratorBrief, upsertBriefBlock } from "../../lib/dispatcher/preflight.mjs";

test("the shared brief routes operator decisions when they arise, including on brief refresh", () => {
  const brief = orchestratorBrief();
  assert.match(brief, /As soon as a question or decision.*operator or project owner.*relay_ask.*person:<id>.*owner.*named manager/);
  assert.match(brief, /also ask in the session, but never leave it there alone/);
  // #17577: the operator could not find an ask the orchestrator said was "in Trantor".
  assert.match(brief, /ask waits in the operator’s Inbox: say "in your Inbox" and name the ask id \(ask #123\), never "in Trantor"/);
  assert.ok(upsertBriefBlock(upsertBriefBlock("", "old brief")).includes(brief));
});

const hub = createServer((req, res) => res.end(JSON.stringify({ messages: [], contracts: [] })));
before(() => new Promise(resolve => hub.listen(0, "127.0.0.1", resolve)));
after(() => hub.close());
const hook = fileURLToPath(new URL("../../hooks/stop-inbox.mjs", import.meta.url));
const run = promisify(execFile);
const prompt = uuid => ({ type: "user", uuid, message: { content: "Check the release." } });
const reply = text => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const ask = (to, failed = false) => [
  { type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__relay__relay_ask", id: "a", input: { to } }] } },
  { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", is_error: failed }] } },
];

async function stop(rows, env = {}, input = {}) {
  const transcript = join(process.env.TMPDIR, "stop-question.jsonl");
  writeFileSync(transcript, rows.map(row => JSON.stringify(row)).join("\n") + "\n");
  const child = run(process.execPath, [hook], {
    env: drillEnv({
      RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_STOP_INBOX: "1",
      TRANTOR_ORCH: "demo", RELAY_PROJECT: "demo", RELAY_SESSION: "host:demo", ...env,
    }),
    timeout: 5000,
  });
  child.child.stdin.end(JSON.stringify({ session_id: "orch-test", transcript_path: transcript, ...input }));
  const { stdout } = await child;
  return JSON.parse(stdout);
}

test("an idle orchestrator gets one reminder per prompt, even if the reply changes", async () => {
  const rows = [prompt("first"), reply("Checks passed.\n\nShip it?  ")];
  const first = await stop(rows);
  assert.equal(first.decision, "block");
  assert.match(first.reason, /relay_ask.*person:/);
  assert.doesNotMatch(first.reason, /\n/);
  assert.deepEqual(await stop(rows), {});
  rows.push(reply("Still waiting. Ship now?"));
  assert.deepEqual(await stop(rows), {});
  rows.push(prompt("second"), reply("The operator must decide whether to ship."));
  assert.equal((await stop(rows)).decision, "block");
});

test("only a successful human request in this turn clears the reminder", async () => {
  for (const to of ["person:owner", "recorder"]) {
    const rows = [prompt(to), ...ask(to), reply("Ship it?")];
    assert.deepEqual(await stop(rows), {});
    assert.equal((await stop([...rows, prompt("next-" + to), reply("Ship it?")])).decision, "block");
  }
  assert.equal((await stop([prompt("failed"), ...ask("person:owner", true), reply("Ship it?")])).decision, "block");
  assert.equal((await stop([prompt("crew"), ...ask("crew"), reply("Ship it?")])).decision, "block");
  assert.equal((await stop([prompt("attempt"), ask("recorder")[0], reply("Ship it?")])).decision, "block");
});

test("a large transcript row cannot hide an earlier request or the current prompt", async () => {
  const large = { type: "request", data: "x".repeat(140 * 1024) };
  const rows = [prompt("wide"), ...ask("person:owner"), large, reply("Ship it?")];
  assert.deepEqual(await stop(rows), {});
  const next = [...rows, prompt("wide-next"), large];
  const input = { last_assistant_message: "Ship it?" };
  assert.equal((await stop(next, {}, input)).decision, "block");
  assert.deepEqual(await stop([...next, reply("Ship now?")]), {});
});

test("seats, ordinary sessions, retries and statements pass through", async () => {
  const rows = [prompt("guard"), reply("Ship it?")];
  assert.deepEqual(await stop(rows, { TRANTOR_SEAT: "worker" }), {});
  assert.deepEqual(await stop(rows, { RELAY_AGENT: "worker" }), {});
  assert.deepEqual(await stop(rows, { TRANTOR_ORCH: "" }), {});
  assert.deepEqual(await stop(rows, { TRANTOR_ORCH: "other" }), {});
  assert.deepEqual(await stop(rows, {}, { agent_id: "subagent" }), {});
  assert.deepEqual(await stop(rows, {}, { stop_hook_active: true }), {});
  assert.deepEqual(await stop([...rows, reply("The operator must decide?\n\nAlready approved.")]), {});
  assert.deepEqual(await stop([...rows, reply("All checks passed.")]), {});
});
