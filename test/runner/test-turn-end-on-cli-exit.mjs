#!/usr/bin/env node
// #14214: a turn must END on the CLI's own exit. A fake CLI prints its result and a resume line,
// leaves a sleeping grandchild holding its streams, and exits 0: the turn must come back done
// within seconds, the scrubber must have flushed to ERRF, and the grandchild must be reaped and
// named. On the old pipeline shape it fails: the turn cuts at the box, the grandchild survives.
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

test("the turn ends on the CLI's own exit and reaps the leaked grandchild (#14214)", async t => {
  const work = fs.mkdtempSync(join(outputDir, "cli-exit-"));
  const bus = join(work, ".agent-bus");
  const bin = join(work, "bin");
  fs.mkdirSync(bus);
  fs.mkdirSync(bin);
  const pidFile = join(work, "grandchild.pid");
  t.after(() => {
    // Belt and braces: even a failed reap must not leak the drill's grandchild — and killing it
    // closes the scrubbers' stdin, so nothing of this drill can hold the test runner's streams.
    if (fs.existsSync(pidFile)) {
      const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
      try { process.kill(pid, "SIGKILL"); } catch {}
    }
    fs.rmSync(work, { recursive: true, force: true });
  });
  fs.writeFileSync(join(bin, "kimi"), `#!/bin/sh
echo 'To resume this session: kimi -r leak-drill-session'
echo 'turn work complete: the drill card is finished, the CLI printed its result and exited on its'
echo 'own, the turn ended at that exit instead of waiting on the pipeline the leaked grandchild'
echo 'keeps open, the scrubber flushed both streams into the capture, and the leftover processes'
echo 'were reaped from the turn process group and named in the report (#14214).'
PIDF=${JSON.stringify(pidFile)} node -e 'require("fs").writeFileSync(process.env.PIDF, String(process.pid)); setInterval(() => {}, 1e6)' &
exit 0
`, { mode: 0o755 });
  const rows = [], logs = [];
  let spawnResult;
  const record = (...args) => logs.push(args.join(" "));
  const context = createContext({
    spawnSeat: (shell, options) => context.spawnSync("/bin/bash", ["-c", shell], options),
    CREW_ADAPTER_VERSION: "crew-v3", SEAT_ENV_FILE: "/nonexistent/seat-env/test.env", IN_SEAT_WORKTREE: false,
    cachedAccountIdentity: { provider: "kimi", subject: null, reason: "subject_unavailable:kimi" },
    ...fs, ...classify, ...usage, ...fitness, join, redactKeys, parseTurnTokens, withEnvFiles, seatSignalPrefix, setTimeout,
    shadowEnv, withSecretExports, resolveSecrets: () => ({}),
    writeTurnState: (agent, proj, patch) => writeTurnState(agent, proj, patch, bus),
    process: { env: drillEnv({ HOME: work, PATH: `${bin}:${process.env.PATH}` }), execPath: process.execPath, kill: process.kill.bind(process) },
    homedir: () => work, hostId: () => "Workstation-A", gitOut: () => "unchanged-head", registerStatus: record,
    latestBusEventId: async () => 0, busActivitySince: async () => false, busMessagesSince: async () => [], turnDelivered: () => false,
    listContainers: () => null, newContainers, recordContainers, snapshotBeforeCut,
    OC_DB: join(work, "absent-opencode.db"),
    banner: record, log: record, cmuxStatus: record, herdrAgent: record, killWatchdog: record,
    spawn: () => ({ unref: record }), telemetry: row => rows.push(row),
    // #14214: NO pipes on the turn shell — a piped stdout would make this drill itself wait for
    // EOF on the very fds the leaked grandchild holds. The turn must end at bash's exit.
    spawnSync: (cmd, args, opts) => {
      if (cmd !== "/bin/bash") return spawnSync(cmd, args, opts);
      spawnResult = spawnSync(cmd, args, opts);
      return spawnResult;
    },
    existsSync: fs.existsSync,
    AGENT: "kimi", PERSONA: "kimi", PROJ: "leak-drill", SESSION: "kimi:leak-drill", HUB: "http://127.0.0.1:1",
    EFFORT: null, EFFORT_FLAG: { flag: "", text: "" },
    TURN_DIR: work, ERRF: join(work, "err.txt"), TRANSCRIPT_DIR: work, RUNNER_ID: "drill",
    MODEL: "", STATE_SCHEMA_FILE: "", TURN: 0, sid: "", inFollowUp: true,
    PRESENCE_MS: 60000, MACHINE_LABEL: "",
    // A 3s box: on the old pipeline shape the turn only ever ends by CUTTING at the box — the
    // discriminator this drill asserts against. The CLI itself exits in ~0.2s.
    TURN_MAX_MS: 3000, TURN_CEILING_MS: 0, TURN_EXTEND_MS: 0, TURN_EXTENSIONS_MAX: 0,
    sessionCard: 0, BOOT_TS: Date.now(), seatBuildCacheEnv: (env) => env, cutChain: [],
    cardTokens: 0, cardCommits: 0, afterTurn, saveWipLogged: record,
    CAPCFG: { cap: 0 }, capFreshTurn: 0,
    DRIVER: "kimi", effortForTurn: () => ({ flag: "", text: "", changed: false }),
  });
  runInContext(`const cli = ${kimiSource};\n${turnSource}`, context);
  await runInContext('runTurn("finish this drill", true)', context);
  const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.equal(spawnResult.status, 0);
  assert.equal(rows[0].outcome, "completed", "the turn must end on the CLI's own exit, not at the box");
  assert.ok(rows[0].duration_ms < 8000, `turn took ${rows[0].duration_ms}ms with a 3s box`);
  assert.equal(context.sid, "leak-drill-session");
  const errf = fs.readFileSync(join(work, "err.txt"), "utf8");
  assert.match(errf, /turn work complete/);                     // the scrubber flushed the CLI's own output
  assert.match(errf, /To resume this session/);                 // ...and the sid line it captured
  // The group kill is immediate, but the reparented grandchild exits as an init-owned zombie
  // that signal 0 still reaches until init reaps it — poll for the ESRCH, bounded.
  const gone = () => { try { process.kill(pid, 0); return false; } catch { return true; } };
  const deadline = Date.now() + 3000;
  while (!gone() && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
  assert.ok(gone(), "the leaked grandchild is gone — reaped from the turn's process group");
  assert.ok(logs.some(l => /reaping \d+ leftover/.test(l)), "the leftover is named in the turn's report");
});
