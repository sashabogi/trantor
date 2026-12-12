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
import { runInContext } from "node:vm";
import { createRunnerContext, evalRunTurn } from "./runner-globals.mjs";

const ROOT = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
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
  const context = createRunnerContext({ work, bus, bin, record, proj: "leak-drill", maxMs: 3000 }, {
    telemetry: row => rows.push(row),
    // #14214: NO pipes on the turn shell — a piped stdout would make this drill itself wait for
    // EOF on the very fds the leaked grandchild holds. The turn must end at bash's exit.
    spawnSync: (cmd, args, opts) => {
      if (cmd !== "/bin/bash") return spawnSync(cmd, args, opts);
      spawnResult = spawnSync(cmd, args, opts);
      return spawnResult;
    },
  });
  evalRunTurn(context);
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
