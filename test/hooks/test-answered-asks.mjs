#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
mkdirSync(join(root, ".agent-bus-out"), { recursive: true });
const scratch = mkdtempSync(join(root, ".agent-bus-out/answered-asks-"));
let rows = [], calls = [], hang = false, malformed = false;
const server = createServer((req, res) => {
  calls.push(req.url);
  if (hang) return;
  res.setHeader("content-type", "application/json");
  res.end(malformed ? "broken" : JSON.stringify(req.url.startsWith("/person-requests") ? { requests: rows } : {}));
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const env = drillEnv({ AGENT_BUS_DIR: scratch, RELAY_DATA_DIR: scratch, RELAY_PROJECT: "probe",
  RELAY_SESSION: "me:probe", RELAY_URL: `http://127.0.0.1:${server.address().port}` });
const hook = join(root, "hooks/answered-asks.mjs");
function run(event, extra = {}, overrides = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hook], { cwd: root, env: { ...env, ...overrides } });
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error("hook exceeded 4 seconds")); }, 4000);
    let stdout = "", stderr = "";
    child.stdout.on("data", data => { stdout += data; });
    child.stderr.on("data", data => { stderr += data; });
    child.on("error", reject);
    child.on("close", code => {
      clearTimeout(timer);
      try { assert.equal(code, 0, stderr); assert.equal(stderr, ""); resolve(JSON.parse(stdout)); } catch (error) { reject(error); }
    });
    const input = { hook_event_name: event, session_id: "instance", cwd: root,
      transcript_path: join(scratch, "not-written-yet.jsonl"), scratchpad_dir: scratch, permission_mode: "default", ...extra };
    if (event === "UserPromptSubmit") input.prompt_id = "prompt-1";
    child.stdin.end(JSON.stringify(input));
  });
}
const question = (ref, extra = {}) => ({ id: ref + 100, ref, type: "question", state: "open", project: "probe",
  asker: "me:probe", to: "owner", askedAt: Date.now() - 10000, ...extra });
let passed = 0;
const check = (name, fn) => { fn(); passed++; console.log(`PASS ${name}`); };
try {
  rows = [question(11), question(12, { to: "person:alice" }), question(13, { asker: "other:probe" }),
    question(14, { state: "withdrawn" }), question(15, { project: "elsewhere" }), question(16, { to: "recorder" }),
    question(17, { to: "crew:probe" }), question(18, { type: "proposal" }), question(19, { former: ["other:probe"] })];
  const typed = { prompt: "yes" };
  const first = await run("UserPromptSubmit", typed);
  const line = first.hookSpecificOutput?.additionalContext;
  check("typed short answer names only this session's open person asks", () => {
    assert.match(line, /11.*12/); assert.doesNotMatch(line, /13|14|15|16|17|18|19/);
    assert.match(line, /withdraw/); assert.equal(line.split("\n").length, 1); assert.equal(first.decision, undefined);
  });
  const stop = await run("Stop");
  check("Stop reminds after typed words", () => { assert.equal(stop.decision, "block"); assert.match(stop.reason, /11.*12/); });
  check("Stop repeats neither ask", () => {});
  assert.deepEqual(await run("Stop"), {});
  await run("UserPromptSubmit", typed);
  assert.deepEqual(await run("Stop"), {});
  rows.push(question(20));
  await run("UserPromptSubmit", typed);
  const fresh = await run("Stop");
  check("a later ask gets its own single reminder", () => {
    assert.match(fresh.reason, /#20/); assert.doesNotMatch(fresh.reason, /#11|#12/);
  });
  assert.deepEqual(await run("Stop", { session_id: "another-instance" }), {});
  assert.deepEqual(await run("UserPromptSubmit", { ...typed, agent_id: "helper" }), {});
  check("session instances and subagents do not share prompt evidence", () => {});
  rows = [question(21)];
  const machinePrompts = ["Another Claude session sent a message: yes", "Stop hook feedback: yes",
    "<cross-session-message>yes</cross-session-message>", "<task-notification>done</task-notification>",
    "<event>yes</event>", "<system-reminder>yes</system-reminder>",
    "You have just taken over via handoff. Recap now.", "FIRST run `trantor claim` to continue"];
  for (const prompt of machinePrompts) {
    const before = calls.length;
    assert.deepEqual(await run("UserPromptSubmit", { session_id: "synthetic", prompt }), {});
    assert.deepEqual(await run("Stop", { session_id: "synthetic" }), {});
    assert.equal(calls.length, before);
  }
  check("known machine beginnings do not count as person prompts", () => {});
  assert.deepEqual(await run("UserPromptSubmit", { session_id: "blank", prompt: "  " }), {});
  assert.deepEqual(await run("Stop", { session_id: "blank" }), {});
  check("empty typed input does not count", () => {});
  rows = [question(31, { askedAt: Date.now() + 60000 })];
  await run("UserPromptSubmit", typed);
  assert.deepEqual(await run("Stop"), {});
  check("words before an ask do not trigger Stop", () => {});
  rows = [question(41)];
  await run("UserPromptSubmit", typed);
  rows = [];
  assert.deepEqual(await run("Stop"), {});
  check("settled ask disappears before Stop", () => {});
  rows = [question(51)];
  await run("UserPromptSubmit", typed);
  assert.deepEqual(await run("Stop", { stop_hook_active: true }), {});
  assert.equal((await run("Stop")).decision, "block");
  check("active Stop retry allows without consuming reminder", () => {});
  const transcript = join(scratch, "transcript.jsonl");
  const askedAt = Date.now() - 20000;
  const at = offset => new Date(askedAt + offset).toISOString();
  const user = (text, extra = {}) => ({ type: "user", sessionId: "transcript-instance", uuid: "row-1",
    timestamp: at(1000), message: { role: "user", content: text }, ...extra });
  const transcriptStop = async (entries, ref, extra = {}) => {
    writeFileSync(transcript, entries.map(row => JSON.stringify(row)).join("\n") + "\n");
    rows = [question(ref, { askedAt })];
    return run("Stop", { session_id: "transcript-instance", transcript_path: transcript, ...extra });
  };
  assert.equal((await transcriptStop([user("yes", { promptSource: "typed" })], 61)).decision, "block");
  assert.deepEqual(await run("Stop", { session_id: "transcript-instance", transcript_path: transcript }), {});
  check("typed transcript user row alone supplies proof once per ask", () => {});
  assert.equal((await transcriptStop([user([{ type: "text", text: "yes" }])], 62)).decision, "block");
  check("older user row without promptSource uses its text", () => {});
  assert.equal((await transcriptStop([{ type: "queue-operation", operation: "enqueue", sessionId: "transcript-instance",
    timestamp: at(2000), content: "yes, use that" }], 63)).decision, "block");
  check("queued person words count without a UserPromptSubmit", () => {});
  assert.deepEqual(await transcriptStop([user("yes", { promptSource: "injected" }),
    user("yes", { timestamp: at(-1), promptSource: "typed" }),
    user("yes", { timestamp: at(0), promptSource: "typed" }),
    user("yes", { isMeta: true }), user("yes", { isSidechain: true }),
    user([{ type: "tool_result", content: "yes" }]),
    { type: "queue-operation", operation: "dequeue", timestamp: at(2000), content: "yes" },
    ...machinePrompts.map(text => user(text)),
    ...machinePrompts.map(content => ({ type: "queue-operation", operation: "enqueue", timestamp: at(2000), content }))], 64), {});
  check("old words, machine rows, tool results and dequeues are not proof", () => {});
  rows = [question(67, { askedAt })];
  await run("UserPromptSubmit", { prompt: "yes", session_id: "long-turn", transcript_path: transcript });
  const toolRows = Array.from({ length: 100 }, (_, index) => ({ type: "user", timestamp: at(3000 + index),
    message: { role: "user", content: [{ type: "tool_result", tool_use_id: `tool-${index}`, content: "x".repeat(4096) }] } }));
  writeFileSync(transcript, [user("yes", { promptSource: "typed" }), ...toolRows].map(row => JSON.stringify(row)).join("\n") + "\n");
  const longTurn = { session_id: "long-turn", transcript_path: transcript };
  assert.equal((await run("Stop", longTurn)).decision, "block");
  assert.deepEqual(await run("Stop", longTurn), {});
  check("saved prompt survives 400 KiB of tool rows and reminds once", () => {});
  await run("UserPromptSubmit", { prompt: "yes", session_id: "transcript-instance", transcript_path: transcript });
  assert.equal((await transcriptStop([user("yes", { promptSource: "injected" })], 65)).decision, "block");
  check("readable transcript without person words retains saved prompt time", () => {});
  rows = [question(68, { askedAt })];
  assert.equal((await run("Stop", { session_id: "transcript-instance" })).decision, "block");
  check("unreadable transcript falls back to saved prompt time", () => {});
  rows = [question(66, { askedAt })];
  writeFileSync(transcript, JSON.stringify(user("yes", { promptSource: "typed" })) + "\n" +
    JSON.stringify({ type: "assistant", message: { content: "x".repeat(2 * 1024 * 1024) } }) + "\n");
  assert.deepEqual(await run("Stop", { session_id: "tail-only", transcript_path: transcript }), {});
  check("Stop reads only the bounded tail, not earlier person words", () => {});
  writeFileSync(transcript, "x".repeat(2 * 1024 * 1024) + "\n" + JSON.stringify(user("yes", { promptSource: "typed" })) + "\n{torn");
  assert.equal((await run("Stop", { session_id: "tail-only", transcript_path: transcript })).decision, "block");
  check("valid tail row survives cut first line and malformed last line", () => {});
  malformed = true;
  assert.deepEqual(await run("UserPromptSubmit", typed), {});
  malformed = false; hang = true;
  const start = Date.now();
  assert.deepEqual(await run("UserPromptSubmit", typed), {});
  assert.ok(Date.now() - start < 3000);
  check("malformed and hanging hub fail quiet within deadline", () => {});
  hang = false;
  const preload = join(scratch, "block-identity.mjs");
  writeFileSync(preload, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = function(path, ...args) {
  if (String(path).includes("/keys/")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10000);
  return read.call(this, path, ...args);
};
syncBuiltinESMExports();`);
  const blockedAt = Date.now();
  assert.deepEqual(await run("UserPromptSubmit", typed, { NODE_OPTIONS: `--import=${preload}` }), {});
  assert.ok(Date.now() - blockedAt < 3000);
  check("outer deadline survives blocked synchronous identity read", () => {});
  assert.deepEqual(await run("UserPromptSubmit", { prompt: 123 }), {});
  check("malformed typed prompt fails quiet", () => {});
  const config = JSON.parse(readFileSync(join(root, "hooks/hooks.json"), "utf8"));
  for (const event of ["UserPromptSubmit", "Stop"]) {
    assert.ok(config.hooks[event].flatMap(group => group.hooks).some(row => row.command.includes("/answered-asks.mjs") && row.timeout <= 5));
  }
  check("both hook events are installed with bounded timeout", () => {});
  console.log(`${passed} passed`);
} finally {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  rmSync(scratch, { recursive: true, force: true });
}
