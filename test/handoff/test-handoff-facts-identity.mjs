#!/usr/bin/env node
import "../isolate-bus.mjs";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0;
let fail = 0;
const ok = (cond, name, detail = "") => {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
  }
};

function runChild(args, { cwd = ROOT, env }) {
  return new Promise((resolve) => {
    execFile(process.execPath, args, { encoding: "utf8", cwd, env, timeout: 60000 }, (error, stdout, stderr) => {
      resolve({ status: error ? (error.code ?? 1) : 0, stdout: stdout || "", stderr: stderr || "" });
    });
  });
}

const work = mkdtempSync(join(tmpdir(), "trantor-15855-"));
const busDir = join(work, ".agent-bus");
mkdirSync(busDir, { recursive: true });
const project = "permit-leads-platform";
const projectDir = join(work, project);
mkdirSync(projectDir, { recursive: true });
const host = "test-mac";
const session = `${host}:${project}`;

const hubEnv = {
  ...drillEnv(),
  HOME: work,
  AGENT_BUS_DIR: busDir,
  RELAY_DATA_DIR: work,
  RELAY_HOST: "127.0.0.1",
  RELAY_AUTH: "enforce",
  RELAY_ENROLL: "tofu",
  RELAY_OVERSEER_TICK_MS: "600000",
  TRANTOR_NO_UPDATE_CHECK: "1",
};
const hub = await startTestHub({ env: hubEnv });

writeFileSync(join(busDir, "config.json"), JSON.stringify({ hubs: { [project]: hub.base } }));

const baseEnv = {
  ...drillEnv(),
  HOME: work,
  AGENT_BUS_DIR: busDir,
  RELAY_HOST_ID: host,
  TRANTOR_NO_UPDATE_CHECK: "1",
  TRANTOR_NO_SCROOGE: "1",
  TRANTOR_NO_HANDOFF_SPAWN: "1",
  TRANTOR_NO_BATON_SPAWN: "1",
  TRANTOR_CARD: "0",
};
delete baseEnv.RELAY_URL;
delete baseEnv.RELAY_DATA_DIR;

console.log("# handoff Facts board read uses the session's enrolled seat identity (#15855)");
try {
  const unsigned = await fetch(`${hub.base}/catchup?project=${project}`).then(r => r.status).catch(() => 0);
  ok(unsigned === 401, `fixture hub enforces auth: unsigned GET /catchup -> 401 (got ${unsigned})`);

  const seedRes = await runChild(["--input-type=module", "-e", `
    import { signedPost } from "${ROOT}/hooks/lib/api.mjs";
    const opts = { session: ${JSON.stringify(session)}, project: ${JSON.stringify(project)} };
    const c1 = await signedPost("/task", { project: ${JSON.stringify(project)}, title: "Ship permit leads intake", assignee: ${JSON.stringify(session)}, status: "doing", by: ${JSON.stringify(session)} }, opts);
    const c2 = await signedPost("/task", { project: ${JSON.stringify(project)}, title: "Verify webhook retry", assignee: "glm:${project}", status: "testing", by: ${JSON.stringify(session)} }, opts);
    const c3 = await signedPost("/task", { project: ${JSON.stringify(project)}, title: "Backfill county index", status: "todo", by: ${JSON.stringify(session)} }, opts);
    const g1 = await signedPost("/verify-gate", { project: ${JSON.stringify(project)}, claim: "Webhook signature verified", by: ${JSON.stringify(session)} }, opts);
    console.log(JSON.stringify({ ok: c1.ok && c2.ok && c3.ok && g1.ok, statuses: [c1.status, c2.status, c3.status, g1.status] }));
  `], { env: baseEnv });
  const seeded = JSON.parse(seedRes.stdout.trim().split("\n").pop() || "{}");
  ok(seeded.ok === true, `enrolled ${session} and seeded doing/testing/todo cards + verify gate`, seedRes.stdout + seedRes.stderr);

  const uuid1 = "200d0201-d6bb-4b79-9018-23348656cb7a";
  const forcedRes = await runChild(["--input-type=module", "-e", `
    import { writeHandoff } from "${ROOT}/hooks/lib/handoff.mjs";
    import { renderFacts } from "${ROOT}/hooks/lib/handoff-facts.mjs";
    import { signedGet } from "${ROOT}/hooks/lib/api.mjs";
    const { record } = writeHandoff({
      projectDir: ${JSON.stringify(projectDir)},
      projectName: ${JSON.stringify(project)},
      sessionId: ${JSON.stringify(uuid1)},
      transcript: "",
      trigger: "clicked",
      summary: "## TASK\\nShip permit leads\\n",
      force: true,
    });
    const log = await signedGet("/handoffs?project=${project}", { session: ${JSON.stringify(session)}, project: ${JSON.stringify(project)} });
    console.log(JSON.stringify({
      board: record.facts?.board,
      rendered: renderFacts(record.facts),
      gates: record.verifyGates || [],
      loggedIds: (log.json?.handoffs || []).map(h => h.id),
      recordId: record.id,
    }));
  `], { env: baseEnv });
  const forced = JSON.parse(forcedRes.stdout.trim().split("\n").pop() || "{}");
  ok(forced.board?.ok === true, "writeHandoff with harness UUID reads the board with no 401", JSON.stringify(forced.board) + "\n" + forcedRes.stderr);
  ok(
    !/401|unknown identity/i.test(forced.rendered || "")
      && (forced.rendered || "").includes("Ship permit leads intake")
      && (forced.rendered || "").includes("Verify webhook retry")
      && (forced.rendered || "").includes("Backfill county index"),
    "rendered Facts list doing, testing and todo cards with no 401",
    forced.rendered,
  );
  ok(
    Array.isArray(forced.gates) && forced.gates.some(g => g.claim === "Webhook signature verified"),
    "verify-gates read uses the enrolled seat identity too",
    JSON.stringify(forced.gates),
  );
  ok(
    Array.isArray(forced.loggedIds) && forced.loggedIds.includes(forced.recordId),
    "forced POST /handoff log lands on the enforcing hub",
    JSON.stringify({ recordId: forced.recordId, loggedIds: forced.loggedIds }),
  );
  ok(!existsSync(join(busDir, "keys", `${uuid1}.json`)), "no rogue unenrolled key file is minted for the harness UUID");

  const uuid2 = "auto-uuid-9999-4c1a-9d01-123456789abc";
  const autoRes = await runChild(["--input-type=module", "-e", `
    import { writeHandoff } from "${ROOT}/hooks/lib/handoff.mjs";
    const first = writeHandoff({
      projectDir: ${JSON.stringify(projectDir)},
      projectName: ${JSON.stringify(project)},
      sessionId: ${JSON.stringify(uuid2)},
      transcript: "",
      trigger: "context-warn",
      summary: "## TASK\\nAuto handoff\\n",
      force: false,
    });
    const second = writeHandoff({
      projectDir: ${JSON.stringify(projectDir)},
      projectName: ${JSON.stringify(project)},
      sessionId: ${JSON.stringify(uuid2)},
      transcript: "",
      trigger: "context-warn",
      summary: "## TASK\\nRepeat auto handoff\\n",
      force: false,
    });
    console.log(JSON.stringify({
      firstBoardOk: first.record?.facts?.board?.ok === true,
      firstCards: (first.record?.facts?.board?.cards || []).map(c => c.title),
      secondSkipped: second.skipped === true,
      secondReason: second.reason || "",
    }));
  `], { env: baseEnv });
  const auto = JSON.parse(autoRes.stdout.trim().split("\n").pop() || "{}");
  ok(
    auto.firstBoardOk && auto.firstCards.includes("Ship permit leads intake"),
    "auto handoff reads board Facts with the enrolled seat identity",
    JSON.stringify(auto) + "\n" + autoRes.stderr,
  );
  ok(
    auto.secondSkipped && auto.secondReason === "storm-guard",
    "storm guard POST /handoff authenticates and suppresses duplicate auto handoffs",
    JSON.stringify(auto),
  );
  ok(!existsSync(join(busDir, "keys", `${uuid2}.json`)), "auto handoff mints no key file for the harness UUID");

  const crossUuid = "cross-uuid-1111-4c1a-9d01-123456789abc";
  const crossRes = await runChild(["--input-type=module", "-e", `
    import { resolveSeat, writeHandoff } from "${ROOT}/hooks/lib/handoff.mjs";
    const resolved = resolveSeat(${JSON.stringify(project)});
    const { record } = writeHandoff({
      projectDir: ${JSON.stringify(projectDir)},
      projectName: ${JSON.stringify(project)},
      sessionId: ${JSON.stringify(crossUuid)},
      transcript: "",
      trigger: "manual-baton",
      summary: "## TASK\\nCross env\\n",
      force: true,
    });
    console.log(JSON.stringify({
      resolved,
      boardOk: record.facts?.board?.ok === true,
      reason: record.facts?.board?.reason || "",
      cards: (record.facts?.board?.cards || []).map(c => c.title),
      sameSession: resolveSeat(${JSON.stringify(project)}, { RELAY_SESSION: "seat:${project}" }),
      agentFallback: resolveSeat(${JSON.stringify(project)}, { RELAY_AGENT_FALLBACK: "opencode" }),
    }));
  `], { env: { ...baseEnv, RELAY_SESSION: "glm-8:trantor", RELAY_AGENT: "glm-8", RELAY_PROJECT: "trantor" } });
  const cross = JSON.parse(crossRes.stdout.trim().split("\n").pop() || "{}");
  ok(
    cross.resolved === session && cross.boardOk && cross.cards.includes("Ship permit leads intake"),
    "inherited RELAY_SESSION/RELAY_AGENT for another project does not poison the board read",
    JSON.stringify(cross) + "\n" + crossRes.stderr,
  );
  ok(
    cross.sameSession === `seat:${project}` && cross.agentFallback === `opencode:${project}`,
    "resolveSeat honors same-project RELAY_SESSION and RELAY_AGENT_FALLBACK",
    JSON.stringify(cross),
  );

  const batonUuid = "baton-uuid-7777-4c1a-9d01-123456789abc";
  const dashed = projectDir.replace(/\//g, "-");
  const claudeDir = join(work, ".claude", "projects", dashed);
  mkdirSync(claudeDir, { recursive: true });
  writeFileSync(
    join(claudeDir, `${batonUuid}.jsonl`),
    `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Ready to hand off." }] } })}\n`,
  );
  for (const f of readdirSync(join(busDir, "handoffs"))) rmSync(join(busDir, "handoffs", f), { force: true });
  const batonRes = await runChild([join(ROOT, "bin", "baton.mjs"), "--write-only"], {
    cwd: projectDir,
    env: { ...baseEnv, CLAUDE_PROJECT_DIR: projectDir },
  });
  const afterFiles = readdirSync(join(busDir, "handoffs")).filter(f => f.startsWith(`${project}-`) && f.endsWith(".json"));
  const batonRec = afterFiles.length ? JSON.parse(readFileSync(join(busDir, "handoffs", afterFiles[0]), "utf8")) : null;
  const stateMd = batonRec?.currentStatePath && existsSync(batonRec.currentStatePath)
    ? readFileSync(batonRec.currentStatePath, "utf8")
    : "";
  ok(
    batonRes.status === 0 && batonRec?.facts?.board?.ok === true,
    "trantor handoff --write-only reads board Facts cleanly for a non-trantor project",
    JSON.stringify({ status: batonRes.status, board: batonRec?.facts?.board, stderr: batonRes.stderr.slice(0, 300) }),
  );
  ok(
    stateMd.includes("Ship permit leads intake")
      && stateMd.includes("Verify webhook retry")
      && stateMd.includes("Backfill county index")
      && !/401|unknown identity|could not be read/i.test(stateMd),
    "project_current_state.md Facts block lists doing/testing/todo cards with no 401",
    stateMd,
  );
} finally {
  await hub.stop();
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
