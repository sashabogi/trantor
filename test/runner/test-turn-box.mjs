#!/usr/bin/env node
// #7742: execute the production runTurn with a real bash/CLI/stdio pipe; stub only hub/UI/watchdog I/O.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runInContext } from "node:vm";
import { createRunnerContext, evalRunTurn, KIMI_CLI_SOURCE, RUN_TURN_SOURCE } from "./runner-globals.mjs";

const ROOT = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const outputDir = join(ROOT, ".agent-bus-out");
fs.mkdirSync(outputDir, { recursive: true });

async function drill(t, maxMs, slow = false, inheritBoxOutput = false, ending = `/bin/sleep ${slow ? 30 : 0.2}`) {
  const work = fs.mkdtempSync(join(outputDir, "turn-box-"));
  const bus = join(work, ".agent-bus");
  const bin = join(work, "bin");
  fs.mkdirSync(bus);
  fs.mkdirSync(bin);
  const sleepFile = join(work, "sleep.pid");
  t.after(() => {
    if (fs.existsSync(sleepFile)) {
      const pid = Number(fs.readFileSync(sleepFile, "utf8").trim());
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    fs.rmSync(work, { recursive: true, force: true });
  });
  fs.writeFileSync(join(bin, "sleep"), `#!/bin/sh
echo $$ > "${sleepFile}"
exec /bin/sleep "$@"
`, { mode: 0o755 });
  fs.writeFileSync(join(bin, "kimi"), `#!/bin/sh
/bin/bash -c 'command -v kill' > "$HOME/cli-kill.txt"
echo 'To resume this session: kimi -r box-drill-session'
echo 'turn work complete: the drill card is finished, the box sleep was reaped, the session id'
echo 'was captured from the resume line, and the telemetry row records a completed turn, so'
echo 'the runner can move on to its next wake without a redelivery ladder or a park (#7759).'
${ending}
`, { mode: 0o755 });
  const rows = [], logs = [];
  let sawMarker = false, spawnResult;
  const record = (...args) => logs.push(args.join(" "));
  const context = createRunnerContext({ work, bus, bin, record, proj: "box-drill", maxMs }, {
    telemetry: row => rows.push(row),
    spawnSync: (cmd, args, opts) => {
      // #14214: only the turn shell itself is observed; the group listing passes through untouched.
      if (cmd !== "/bin/bash") return spawnSync(cmd, args, opts);
      assert.deepEqual(Array.from(opts.stdio), ["ignore", "inherit", "inherit"]);
      const observed = [...args];
      observed[1] = `trap 'type -t kill > "$HOME/supervisor-kill.txt"' EXIT\n${observed[1]}`;
      spawnResult = spawnSync(cmd, observed, { ...opts, stdio: ["ignore", "pipe", "pipe"] });
      return spawnResult;
    },
    existsSync: path => {
      const exists = fs.existsSync(path);
      if (path === join(bus, "turncut-kimi-box-drill") && exists) sawMarker = true;
      return exists;
    },
  });
  const turnSource = inheritBoxOutput ? RUN_TURN_SOURCE.replace(") >/dev/null 2>&1 & boxpid", ") & boxpid") : RUN_TURN_SOURCE;
  evalRunTurn(context, `const cli = ${KIMI_CLI_SOURCE};\n${turnSource}`);
  await runInContext('runTurn("finish this drill", true)', context);
  assert.match(fs.readFileSync(join(work, "cli-kill.txt"), "utf8"), /\/signal-guard\/\d+\/kill\n$/);
  assert.equal(fs.readFileSync(join(work, "supervisor-kill.txt"), "utf8"), "builtin\n");
  return { rows, context, spawnResult, sawMarker, sleepFile, logs };
}

for (const inheritOutput of [false, true]) {
  test(`fast sid turn finishes and reaps the box sleep (box output inherited: ${inheritOutput})`, async t => {
    const r = await drill(t, 10000, false, inheritOutput);
    assert.equal(r.spawnResult.status, 0);
    assert.equal(r.context.sid, "box-drill-session");
    assert.equal(r.rows[0].outcome, "completed");
    assert.equal(r.rows[0].card, 0, "no card bound → the ledger row carries card 0 (#7762)");
    assert.ok(r.rows[0].duration_ms < 4000, `turn took ${r.rows[0].duration_ms}ms with a 10s box`);
    assert.equal(r.sawMarker, false);
    const pid = Number(fs.readFileSync(r.sleepFile, "utf8").trim());
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
}

test("a real box cut writes the marker and records a cut outcome", async t => {
  const r = await drill(t, 1000, true);
  assert.equal(r.sawMarker, true);
  assert.equal(r.rows[0].outcome, "cut");
  assert.equal(r.rows[0].cut, true);
  assert.equal(r.context.lastTurnCut, true);
  assert.ok(r.rows[0].duration_ms < 5000);
  assert.equal(r.spawnResult.error, undefined);
});

const STALL_MARKER = '"$HOME/.agent-bus/turnstall-kimi-box-drill"';

test("a turn that ends by itself after the stall marker keeps its own exit code (#17965)", async t => {
  const r = await drill(t, 10000, false, false, `: > ${STALL_MARKER}`);
  assert.equal(r.spawnResult.status, 0);
});

test("a turn the box ends at the stall marker exits 137, also when the CLI stops politely (#17965)", async t => {
  const r = await drill(t, 20000, false, false, `trap 'exit 0' TERM; : > ${STALL_MARKER}; /bin/sleep 30 & wait`);
  assert.equal(r.spawnResult.status, 137);
  assert.equal(r.context.lastTurnStalled, true);
});

test("a disabled box still captures the sid without creating a timer", async t => {
  const r = await drill(t, 0);
  assert.equal(r.context.sid, "box-drill-session");
  assert.equal(r.rows[0].outcome, "completed");
  assert.equal(r.sawMarker, false);
  assert.equal(fs.existsSync(r.sleepFile), false);
});
