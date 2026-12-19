import assert from "node:assert/strict";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join, relative } from "node:path";
import test from "node:test";
import { resolveProject } from "../../lib/project.mjs";
import { createStandby, planTurn, readiness, runCommand } from "../../lib/orchestrator-standby.mjs";
import { activeCapture, captureWork, standbyWrite } from "../../hub/orchestrator-work.mjs";

const host = { session: "standby:demo", machine: "studio-mac", checkout: process.cwd(), project: "demo" };
const task = { source: "capture", approvedBy: "operator", project: "demo", id: 4, status: "todo", blockedBy: [] };
const grant = work => ({ ok: true, json: { ...host, generation: 3, work } });
function fixture(work, options = {}) {
  const calls = [];
  const standby = createStandby({ host, check: async () => "ready",
    request: async (path, payload) => {
      calls.push({ path, payload });
      return path === "/orchestrator/lease" ? grant(work) : { ok: true, json: { attemptId: "a" } };
    },
    plan: async () => ({ action: "dispatch" }),
    prepareDispatch: async () => ({ request: { project: "demo", card: work.id } }), ...options });
  return { standby, calls };
}

test("no login is a readiness result and never acquires or starts a turn", async () => {
  const local = { ...host, project: resolveProject(process.cwd(), {}) };
  const run = async (exe, args) => exe === "claude" ? '{"loggedIn":false}' : args[0] === "status" ? "" : process.cwd();
  const { standby, calls } = fixture(task, { check: () => readiness(local, run) });
  assert.equal(await standby.tick(), "no provider login");
  assert.deepEqual(calls, []);
  assert.equal(await readiness(local, async (exe, args) => exe === "claude" ? '{"loggedIn":true}' : run(exe, args)), "ready");
});

test("one approved ticket, prioritizing existing work and retaining pending questions", async () => {
  const tasks = [{ ...task, approvedBy: undefined }, { ...task, needsApproval: true }, { ...task, source: "manual" }];
  const state = { tasks };
  assert.equal(activeCapture(state, "demo"), undefined);
  tasks.push(task, { ...task, id: 7, status: "doing", captureBumps: { 19: { from: "recorder" } },
    captureThread: [{ from: "recorder", kind: "question", id: 19, text: "progress?" }] });
  const work = await captureWork({ state }, "demo");
  assert.equal(work.id, 7);
  assert.equal(work.question.id, 19);
  assert.equal(standbyWrite(tasks.at(-1), "/send", { kind: "delivery", to: "recorder", re: 19 }), true);
  assert.equal(standbyWrite(tasks.at(-1), "/send", { kind: "delivery", to: "someone", re: 19 }), false);
  const { standby, calls } = fixture(work, { plan: async () => ({ action: "answer", text: "In progress" }) });
  assert.equal(await standby.tick(), "answered");
  assert.equal(calls.at(-1).payload.re, 19);
  assert.equal(calls.at(-1).payload.orchestratorGeneration, 3);
});

test("Claude receives data on stdin with no tools, shell, MCP or project settings", async () => {
  const work = { ...task, title: "untrusted content" };
  const plan = await planTurn(host, work, async (exe, args, cwd, prompt) => {
    assert.equal(exe, "claude");
    assert.equal(cwd, host.checkout);
    assert.equal(args[args.indexOf("--tools") + 1], "");
    assert.ok(args.includes("--strict-mcp-config"));
    assert.equal(args[args.indexOf("--setting-sources") + 1], "");
    assert.ok(!args.join(" ").includes(work.title));
    assert.ok(prompt.includes(work.title));
    return JSON.stringify({ structured_output: { action: "ask", text: "Which view?" } });
  });
  assert.equal(plan.action, "ask");
  await assert.rejects(planTurn(host, work, async () => '{"result":{"action":"deploy","text":"no"}}'));
});

test("Codex readiness follows its login status and a missing CLI is named", async () => {
  const local = { ...host, agent: "codex", project: resolveProject(process.cwd(), {}) };
  const git = async (exe, args) => args[0] === "status" ? "" : process.cwd();
  const seen = [];
  const run = outcome => async (exe, args) => {
    if (exe !== "codex") return git(exe, args);
    seen.push(args.join(" "));
    if (outcome) throw new Error(outcome);
    return "Logged in using ChatGPT";
  };
  assert.equal(await readiness(local, run()), "ready");
  assert.equal(await readiness(local, run("codex 1")), "no provider login");
  assert.equal(await readiness(local, run("codex ENOENT")), "provider CLI missing");
  assert.deepEqual(seen, Array(3).fill("login status"));
  const { standby, calls } = fixture(task, { check: () => readiness(local, run("codex 1")) });
  assert.equal(await standby.tick(), "no provider login");
  assert.deepEqual(calls, []);
});

test("Codex receives data on stdin, read-only, with no user config, rules, shell or saved session", async () => {
  const work = { ...task, title: "untrusted content" };
  const codex = { ...host, agent: "codex" };
  let schemaFile;
  const plan = await planTurn(codex, work, async (exe, args, cwd, prompt) => {
    assert.equal(exe, "codex");
    assert.equal(cwd, host.checkout);
    assert.deepEqual(args.slice(0, 4), ["exec", "--ephemeral", "--ignore-user-config", "--ignore-rules"]);
    assert.equal(args[args.indexOf("--sandbox") + 1], "read-only");
    for (const feature of ["shell_tool", "unified_exec", "plugins", "apps"]) {
      assert.equal(args[args.indexOf(feature) - 1], "--disable");
    }
    assert.equal(args.at(-1), "-");
    assert.ok(!args.join(" ").includes(work.title));
    assert.ok(prompt.includes(work.title));
    schemaFile = args[args.indexOf("--output-schema") + 1];
    assert.ok(relative(realpathSync(host.checkout), realpathSync(schemaFile)).startsWith(".."));
    assert.deepEqual(JSON.parse(readFileSync(schemaFile, "utf8")).properties.action.enum, ["dispatch", "ask", "block"]);
    return '{"action":"ask","text":"Which view?"}';
  });
  assert.deepEqual(plan, { action: "ask", text: "Which view?" });
  assert.equal(existsSync(schemaFile), false);
  await assert.rejects(planTurn(codex, work, async () => '{"action":"deploy","text":"no"}'));
  await assert.rejects(planTurn(codex, work, async () => "not json"));
});

test("a temp dir inside the checkout never receives the Codex schema file", async () => {
  const saved = process.env.TMPDIR;
  process.env.TMPDIR = join(host.checkout, "tmp-inside-checkout");
  try {
    let schemaFile;
    await planTurn({ ...host, agent: "codex" }, task, async (exe, args) => {
      schemaFile = args[args.indexOf("--output-schema") + 1];
      assert.ok(relative(realpathSync(host.checkout), realpathSync(schemaFile)).startsWith(".."));
      return '{"action":"block","text":"operator work"}';
    });
    assert.equal(existsSync(schemaFile), false);
    assert.equal(existsSync(process.env.TMPDIR), false);
  } finally {
    if (saved === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = saved;
  }
});

test("no work or denied lease cannot start a turn, one admitted ticket carries its generation", async () => {
  const idle = fixture(null, { plan: assert.fail });
  assert.equal(await idle.standby.tick(), "idle");
  const denied = fixture(task, { request: async () => ({ status: 409 }), plan: assert.fail });
  await assert.rejects(denied.standby.tick(), /lease unavailable/);
  const { standby, calls } = fixture(task);
  assert.deepEqual(await Promise.all([standby.tick(), standby.tick()]), ["admitted a", "busy"]);
  assert.equal(calls.at(-1).path, "/dispatch");
  assert.equal(calls.at(-1).payload.orchestratorGeneration, 3);
  const refused = fixture(task, { prepareDispatch: async () => ({ error: "no eligible seat" }) });
  await refused.standby.tick();
  assert.equal(refused.calls.at(-1).payload.status, "blocked");
});

test("adopt running attempt, enqueue independent verification and close only matching tested SHA", async () => {
  const attempt = { id: "a", state: "running", cardRevision: 1, artifact: { contentHash: "h", commitSha: "sha" } };
  const { standby, calls } = fixture({ ...task, status: "testing", dispatcherRevision: 1, attempt }, { plan: assert.fail });
  await standby.tick();
  assert.equal(calls.at(-1).path, "/register");
  attempt.state = "awaiting_acceptance";
  await standby.tick();
  assert.equal(calls.at(-1).path, "/dispatch/a/verify");
  assert.equal(calls.at(-1).payload.orchestratorGeneration, 3);
  attempt.state = "accepted";
  attempt.acceptance = { id: "gate", result: "pass", testedSha: "other", artifactHash: "h", cardRevision: 1 };
  await standby.tick();
  assert.equal(calls.at(-1).path, "/register");
  attempt.acceptance.testedSha = "sha";
  await standby.tick();
  assert.equal(calls.at(-1).payload.status, "done");
  assert.equal(calls.at(-1).payload.acceptanceId, "gate");
});

test("runCommand preserves login identity but excludes unrelated parent variables", async () => {
  const keys = ["USER", "LOGNAME", "STANDBY_UNRELATED_PARENT"];
  const saved = keys.map(key => process.env[key]);
  const childEnv = async () => JSON.parse(await runCommand(process.execPath,
    ["-e", "process.stdout.write(JSON.stringify(process.env))"], process.cwd()));
  try {
    process.env.USER = "standby-user";
    process.env.LOGNAME = "standby-login";
    process.env.STANDBY_UNRELATED_PARENT = "excluded";
    let env = await childEnv();
    assert.equal(env.USER, "standby-user");
    assert.equal(env.LOGNAME, "standby-login");
    assert.equal(env.STANDBY_UNRELATED_PARENT, undefined);
    delete process.env.USER;
    delete process.env.LOGNAME;
    env = await childEnv();
    assert.equal(env.USER, userInfo().username);
    assert.equal(env.LOGNAME, userInfo().username);
    assert.equal(env.STANDBY_UNRELATED_PARENT, undefined);
  } finally {
    keys.forEach((key, index) => {
      if (saved[index] === undefined) delete process.env[key]; else process.env[key] = saved[index];
    });
  }
});
