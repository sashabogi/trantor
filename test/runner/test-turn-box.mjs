#!/usr/bin/env node
// #7742: execute the production runTurn with a real bash/CLI/stdio pipe; stub only hub/UI/watchdog I/O.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { drillEnv } from "../drill-env.mjs";
import * as classify from "../../lib/classify-failure.mjs";
import { redactKeys } from "../../lib/redact.mjs";
import { parseTurnTokens } from "../../lib/turn-policy.mjs";
import { writeTurnState } from "../../lib/turnstate.mjs";
import { withEnvFiles } from "../../lib/project.mjs";
import { seatSignalPrefix } from "../../lib/seat-signal-guard.mjs";
import { shadowEnv, withSecretExports } from "../../lib/secrets.mjs";
import { afterTurn } from "../../lib/burn-guard.mjs";
import { snapshotBeforeCut } from "../../bin/cut-snapshot.mjs";
import { newContainers, recordContainers } from "../../lib/docker-janitor.mjs";
import * as usage from "../../lib/turn-usage.mjs";
import * as fitness from "../../lib/fitness.mjs";

const ROOT = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const source = fs.readFileSync(join(ROOT, "bin/crew-runner.mjs"), "utf8");
const turnSource = source.slice(source.indexOf("async function runTurn("), source.indexOf("\n// What the NEXT state step"))
  .replaceAll("import.meta.dirname", JSON.stringify(join(ROOT, "bin")));
const kimiSource = source.match(/kimi:\s*({ first:[\s\S]*?sid:.*? }),/)[1];
const outputDir = join(ROOT, ".agent-bus-out");
fs.mkdirSync(outputDir, { recursive: true });

async function drill(t, maxMs, slow = false, inheritBoxOutput = false) {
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
/bin/sleep ${slow ? 30 : 0.2}
`, { mode: 0o755 });
  const rows = [], logs = [];
  let sawMarker = false, spawnResult;
  const record = (...args) => logs.push(args.join(" "));
  const context = createContext({
    spawnSeat: (shell, options) => context.spawnSync("/bin/bash", ["-c", shell], options),
    CREW_ADAPTER_VERSION: "crew-v3", SEAT_ENV_FILE: "/nonexistent/seat-env/test.env", IN_SEAT_WORKTREE: false,
    cachedAccountIdentity: { provider: "kimi", subject: null, reason: "subject_unavailable:kimi" },
    ...fs, ...classify, ...usage, ...fitness, join, redactKeys, parseTurnTokens, withEnvFiles, seatSignalPrefix, setTimeout,
    // #6393: the store is keychain I/O, stubbed empty like the hub; the shell helpers are the real ones.
    shadowEnv, withSecretExports, resolveSecrets: () => ({}),
    // #7749: the real turn-state writer, aimed at the drill's bus dir — not the live ~/.agent-bus.
    writeTurnState: (agent, proj, patch) => writeTurnState(agent, proj, patch, bus),
    // #14214: the group reaper runs for real in this drill — the real kill, from the test process.
    process: { env: drillEnv({ HOME: work, PATH: `${bin}:${process.env.PATH}` }), execPath: process.execPath, kill: process.kill.bind(process) },
    homedir: () => work, hostId: () => "Workstation-A", gitOut: () => "unchanged-head", registerStatus: record,
    // #7759 helpers, stubbed like gitOut: no hub in this sandbox, so bus activity reads as none.
    latestBusEventId: async () => 0, busActivitySince: async () => false, busMessagesSince: async () => [], turnDelivered: () => false,
    // #9778: runTurn snapshots containers at both ends — docker reads as absent in this sandbox.
    listContainers: () => null, newContainers, recordContainers, snapshotBeforeCut,
    OC_DB: join(work, "absent-opencode.db"),
    banner: record, log: record, cmuxStatus: record, herdrAgent: record, killWatchdog: record,
    spawn: () => ({ unref: record }), telemetry: row => rows.push(row),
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
    AGENT: "kimi", PERSONA: "kimi", PROJ: "box-drill", SESSION: "kimi:box-drill", HUB: "http://127.0.0.1:1",
    // module consts the extracted runTurn reads (#7777): this sandbox launches with no CREW_EFFORT,
    // so the effort record is null and its flag renders as the empty string — byte-identical command.
    EFFORT: null, EFFORT_FLAG: { flag: "", text: "" },
    TURN_DIR: work, ERRF: join(work, "err.txt"), TRANSCRIPT_DIR: work, RUNNER_ID: "drill",
    MODEL: "", STATE_SCHEMA_FILE: "", TURN_MAX_MS: maxMs, TURN: 0, sid: "", inFollowUp: true,
    PRESENCE_MS: 60000, MACHINE_LABEL: "",
    // #7761: no ceiling here, so the box is the plain wall-clock box these drills measure.
    TURN_CEILING_MS: 0, TURN_EXTEND_MS: 0, TURN_EXTENSIONS_MAX: 0,
    // #7762: runTurn's telemetry row reads the module-scope sessionCard (0 = no card yet).
    sessionCard: 0,
    // #13923: runTurn exports the seat-instance stamp into the turn shell.
    BOOT_TS: Date.now(),
    seatBuildCacheEnv: (env) => env,   // #12270: the shared-cache env is the runner's; identity here
    // #7914: runTurn records each BOX cut on the module-scope cut chain the park notice reads.
    cutChain: [],
    // #13474: runTurn feeds the burn counters and saves WIP at a cut; neither is under test here.
    cardTokens: 0, cardCommits: 0, afterTurn, saveWipLogged: record,
    // #11855: the card context cap is off here; these drills measure the box, not the cap.
    CAPCFG: { cap: 0 }, capFreshTurn: 0,
    DRIVER: "kimi", effortForTurn: () => ({ flag: "", text: "", changed: false }),
  });
  runInContext(`const cli = ${kimiSource};\n${inheritBoxOutput ? turnSource.replace(") >/dev/null 2>&1 & boxpid", ") & boxpid") : turnSource}`, context);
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

test("a disabled box still captures the sid without creating a timer", async t => {
  const r = await drill(t, 0);
  assert.equal(r.context.sid, "box-drill-session");
  assert.equal(r.rows[0].outcome, "completed");
  assert.equal(r.sawMarker, false);
  assert.equal(fs.existsSync(r.sleepFile), false);
});
