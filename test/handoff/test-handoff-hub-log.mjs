#!/usr/bin/env node
// #14823 regression. The Dashboard's Recent handoffs reads the hub's GET /handoffs, and the only
// writer of that log was the storm-guard POST in writeHandoff, which a forced handoff skipped. Every
// manual skill, baton and at-wall handoff is forced, so the panel said "No handoffs yet" right after
// the orchestrator handed off. A forced handoff must land in the hub's log; an auto one still does.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (c, name) => { c ? pass++ : fail++; console.log(`  ${c ? "✓" : "✗"} ${name}`); };

const work = mkdtempSync(join(tmpdir(), "trantor-14823-"));
const busDir = join(work, ".agent-bus");
mkdirSync(busDir, { recursive: true });
const projectDir = join(work, "demo");
mkdirSync(projectDir, { recursive: true });
const env = { ...drillEnv(), HOME: work, AGENT_BUS_DIR: busDir, RELAY_DATA_DIR: work, TRANTOR_NO_UPDATE_CHECK: "1" };
const hub = await startTestHub({ env });

function writeIn(args) {
  return execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { writeHandoff } from "${ROOT}/hooks/lib/handoff.mjs";
    const r = writeHandoff(${JSON.stringify(args)});
    console.log(JSON.stringify({ id: r.record?.id || "", skipped: !!r.skipped }));
  `], { encoding: "utf8", cwd: ROOT, env: { ...env, RELAY_URL: hub.base, TRANTOR_CARD: "0" } }).trim().split("\n").pop();
}
const logged = () => fetch(`${hub.base}/handoffs?project=demo`).then(r => r.json()).then(j => j.handoffs || []);

console.log("# forced handoffs reach the hub's handoff log (#14823)");
try {
  ok((await logged()).length === 0, "fixture: the hub's handoff log starts empty");

  // The write-handoff.mjs shape: no session id, manual trigger, forced.
  const manual = JSON.parse(writeIn({ projectDir, projectName: "demo", sessionId: "", transcript: "", trigger: "manual-baton", summary: "## Work\nsomething", force: true }));
  ok(manual.id.startsWith("demo-"), `forced handoff wrote a record (${manual.id})`);
  const afterManual = await logged();
  ok(afterManual.length === 1, `GET /handoffs lists the forced handoff (got ${afterManual.length})`);
  ok(afterManual[0]?.trigger === "manual-baton" && afterManual[0]?.id === manual.id && afterManual[0]?.forced === true,
     `the row names its trigger, record id and forced flag (${JSON.stringify(afterManual[0])})`);
  ok(!!afterManual[0]?.session, `the row carries a session even when the writer had none (${afterManual[0]?.session})`);

  // The auto path still goes through the storm guard and is logged once, not twice.
  writeIn({ projectDir, projectName: "demo", sessionId: "s-auto", transcript: "", trigger: "context-warn", summary: "## Work\nauto" });
  const afterAuto = await logged();
  ok(afterAuto.length === 2 && afterAuto.filter(h => h.session === "s-auto").length === 1,
     `an auto handoff is logged exactly once (rows ${afterAuto.length})`);
  // The storm guard only works if the hub can read the POST body: a second auto handoff from the
  // same session inside the cooldown is refused, not written.
  const again = JSON.parse(writeIn({ projectDir, projectName: "demo", sessionId: "s-auto", transcript: "", trigger: "context-warn", summary: "## Work\nagain" }));
  ok(again.skipped === true, `a repeat auto handoff inside the cooldown is skipped by the storm guard (skipped=${again.skipped})`);
} finally {
  await hub.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
