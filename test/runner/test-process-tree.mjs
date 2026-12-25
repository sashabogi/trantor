#!/usr/bin/env node
// #17965: a limit or a turn end stops the whole tree, also a descendant that left the group.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { runInContext } from "node:vm";
import { createRunnerContext, evalRunTurn } from "./runner-globals.mjs";
import { runGate } from "../../lib/state/gate.mjs";
import { runSuite } from "../lib/suite-process.mjs";

const ROOT = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const outDir = join(ROOT, ".agent-bus-out");
fs.mkdirSync(outDir, { recursive: true });
const made = [], pidFiles = [];
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const scratch = name => { const dir = fs.mkdtempSync(join(outDir, `${name}-`)); made.push(dir); return dir; };
const pidIn = file => Number(fs.readFileSync(file, "utf8"));
after(() => {
  for (const file of pidFiles) if (fs.existsSync(file) && alive(pidIn(file))) process.kill(pidIn(file), "SIGKILL");
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

// A parent that starts a child in its own group, the way a test runner starts its workers. The
// child ignores SIGTERM when asked, so only the KILL after the grace time ends it.
function leaver(dir, { stubborn = false, stay = true } = {}) {
  const pidFile = join(dir, "left.pid"), script = join(dir, "leaver.mjs");
  pidFiles.push(pidFile);
  const child = `${stubborn ? "process.on('SIGTERM',()=>{});" : ""}require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1e6)`;
  fs.writeFileSync(script, `import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { detached: true, stdio: "ignore" }).unref();
setInterval(() => { if (!${stay} && existsSync(${JSON.stringify(pidFile)})) process.exit(0); }, 20);
`);
  return { script, pidFile };
}
async function gone(pidFile) {
  assert.ok(fs.existsSync(pidFile), "the descendant started");
  const deadline = Date.now() + 10_000;
  while (alive(pidIn(pidFile)) && Date.now() < deadline) await new Promise(done => setTimeout(done, 100));
  assert.equal(alive(pidIn(pidFile)), false, "a descendant that left the group is still running after 10 s");
}

test("the gate's time limit stops the whole tree", async () => {
  const dir = scratch("tree-gate");
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const { script, pidFile } = leaver(dir, { stubborn: true });
  // `; true` keeps sh alive as a parent, as `npm test` does.
  const got = runGate({}, { cwd: dir, env: { TRANTOR_STATE_GATE: `'${process.execPath}' '${script}'; true`, TRANTOR_STOP_GRACE_MS: "500" }, maxMs: 2000 });
  assert.equal(got.exit, 124);
  await gone(pidFile);
});

test("a suite's time limit stops the whole tree", async () => {
  const dir = scratch("tree-suite");
  const { script, pidFile } = leaver(dir);
  const got = await runSuite({ rel: "leaver", cmd: [process.execPath, [script]] }, { root: dir, timeoutMs: 2000 });
  assert.equal(got.timedOut, true);
  await gone(pidFile);
});

test("a suite that ends on its own leaves nothing either", async () => {
  const dir = scratch("tree-suite-exit");
  const { script, pidFile } = leaver(dir, { stay: false });
  const got = await runSuite({ rel: "leaver", cmd: [process.execPath, [script]] }, { root: dir, timeoutMs: 20_000 });
  assert.equal(got.timedOut, false);
  await gone(pidFile);
});

async function turn({ maxMs, stay }) {
  const work = scratch("tree-turn"), bus = join(work, ".agent-bus"), bin = join(work, "bin");
  fs.mkdirSync(bus);
  fs.mkdirSync(bin);
  const { script, pidFile } = leaver(work, { stay: false });
  fs.writeFileSync(join(bin, "kimi"), `#!/bin/sh
echo "$TRANTOR_TURN_MARK $TRANTOR_RUN_MARKS" > '${join(work, "marks")}'
echo 'To resume this session: kimi -r tree-drill-session'
echo 'turn work complete: the drill card is finished, the CLI printed its result, and a process it'
echo 'started in a group of its own is still running, which the runner has to end with the turn.'
'${process.execPath}' '${script}'
${stay ? "sleep 30" : "exit 0"}
`, { mode: 0o755 });
  const rows = [], logs = [];
  const context = createRunnerContext({ work, bus, bin, record: (...a) => logs.push(a.join(" ")), proj: "tree-drill", maxMs },
    { telemetry: row => rows.push(row) });
  evalRunTurn(context);
  await runInContext('runTurn("finish this drill", true)', context);
  const [own, marks] = fs.readFileSync(join(work, "marks"), "utf8").trim().split(" ");
  return { rows, logs, pidFile, own, marks };
}

test("a turn end stops what left the turn's group", async () => {
  const r = await turn({ maxMs: 30_000, stay: false });
  assert.equal(r.rows[0].outcome, "completed");
  // The guardian spares by this: the turn says which run mark is its own.
  assert.equal(r.own, r.marks.split(",").at(-1));
  await gone(r.pidFile);
});

test("a box cut stops what left the turn's group and still reads as a cut", async () => {
  const r = await turn({ maxMs: 3000, stay: true });
  assert.equal(r.rows[0].outcome, "cut");
  await gone(r.pidFile);
});
