#!/usr/bin/env node
import assert from "node:assert/strict";
import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { loadOrCreate, signRequest } from "../../lib/identity.mjs";
import { taskExtra, taskFromRow } from "../../lib/store-pg.mjs";
import { drillEnv, scrubIdentityEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0;
let fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) {
    pass++;
    console.log(`  PASS  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`);
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

scrubIdentityEnv();
const outRoot = resolve(".agent-bus-out");
mkdirSync(outRoot, { recursive: true });
const dir = mkdtempSync(join(outRoot, "checklist-evidence-"));
const busDir = join(dir, ".agent-bus");
mkdirSync(busDir, { recursive: true });
const project = "evproj";
const orchName = `mac:${project}`;
const seatName = `glm:${project}`;
Object.assign(process.env, { HOME: dir, AGENT_BUS_DIR: busDir, RELAY_PROJECT: project });

let hub = await startTestHub({
  dir,
  env: { AGENT_BUS_DIR: busDir, RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" },
});
let mcpHub = null;
let mcpProc = null;

async function post(base, identity, path, payload) {
  const body = JSON.stringify(payload);
  const headers = identity ? signRequest(identity, { method: "POST", path, body }) : {};
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
  return { status: res.status, json: await res.json() };
}

async function get(base, identity, path) {
  const headers = identity ? signRequest(identity, { method: "GET", path }) : {};
  const res = await fetch(base + path, { method: "GET", headers });
  return { status: res.status, json: await res.json() };
}

async function enroll(base, owner, name, peerKind) {
  const identity = loadOrCreate(name, "agent");
  const inv = await post(base, owner, "/invite", { scopes: [{ project, role: "write" }], ttlSec: 3600 });
  assert.equal(inv.status, 200);
  const enr = await post(base, identity, "/enroll", { token: inv.json.token, name, kind: "agent" });
  assert.equal(enr.status, 200);
  const reg = await post(base, identity, "/register", { session: name, project, kind: peerKind });
  assert.equal(reg.status, 200);
  return identity;
}

async function spawnMcp(base, session, extraEnv = {}) {
  const m = spawn("node", [join(ROOT, "mcp.mjs")], {
    cwd: dir,
    env: {
      ...drillEnv(),
      HOME: dir,
      AGENT_BUS_DIR: busDir,
      RELAY_URL: base,
      RELAY_SESSION: session,
      RELAY_PROJECT: project,
      RELAY_HEARTBEAT_MS: "600000",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  let rpcId = 0;
  m.stdout.on("data", (d) => {
    buf += d;
    let idx;
    while ((idx = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) {
          pending.get(msg.id)(msg);
          pending.delete(msg.id);
        }
      } catch {}
    }
  });
  const rpc = (method, params, timeoutMs = 30000) => {
    const id = ++rpcId;
    const p = new Promise((res, rej) => {
      pending.set(id, res);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          rej(new Error(`rpc ${method} timed out`));
        }
      }, timeoutMs);
    });
    m.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
  m.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return {
    proc: m,
    rpc,
    call: (name, args) => rpc("tools/call", { name, arguments: args }),
  };
}

console.log("# trantor checklist evidence + seat testing gate (#15356)");

try {
  const owner = loadOrCreate("operator", "human");
  const ownerEnr = await post(hub.base, owner, "/enroll", {
    name: "operator",
    kind: "human",
    scopes: [{ project: "*", role: "owner" }],
  });
  assert.equal(ownerEnr.status, 200);
  const orch = await enroll(hub.base, owner, orchName, "orch");
  const seat = await enroll(hub.base, owner, seatName, "agent");

  const created = await post(hub.base, orch, "/task", {
    project,
    title: "evidence gated card",
    status: "doing",
    assignee: seatName,
    by: orchName,
    checklist: ["write hub test", "update route", "update docs"],
  });
  assert.equal(created.status, 200);
  const cardId = created.json.task.id;

  const bareTick = await post(hub.base, seat, "/task/checklist-toggle", {
    id: cardId,
    index: 0,
    done: true,
    by: seatName,
  });
  ok("seat can tick an item without evidence on toggle", bareTick.status === 200 && bareTick.json.task.checklist[0].done === true && bareTick.json.task.checklist[0].evidence === undefined);

  const refusedAll = await post(hub.base, seat, "/task/update", {
    id: cardId,
    status: "testing",
    note: "done",
    by: seatName,
  });
  ok("seat move to testing refused with 409", refusedAll.status === 409, `status=${refusedAll.status}`);
  ok(
    "409 names every unevidenced or unticked item",
    refusedAll.json.error.includes("write hub test")
      && refusedAll.json.error.includes("update route")
      && refusedAll.json.error.includes("update docs")
      && refusedAll.json.missing?.length === 3,
    JSON.stringify(refusedAll.json),
  );

  const afterRefusal = (await get(hub.base, orch, `/card?id=${cardId}`)).json.task;
  ok("refused move leaves card status and history unchanged", afterRefusal.status === "doing" && afterRefusal.history.length === 1);

  const blankEv = await post(hub.base, seat, "/task/checklist-toggle", {
    id: cardId,
    index: 0,
    done: true,
    evidence: "   ",
    by: seatName,
  });
  ok("whitespace-only evidence is not stored", blankEv.status === 200 && blankEv.json.task.checklist[0].evidence === undefined);

  const longEv = "proof: " + "x".repeat(350);
  const withEv0 = await post(hub.base, seat, "/task/checklist-toggle", {
    id: cardId,
    index: 0,
    done: true,
    evidence: longEv,
    by: seatName,
  });
  ok(
    "evidence is stored and capped at 300 chars",
    withEv0.status === 200 && withEv0.json.task.checklist[0].evidence.length === 300,
    `len=${withEv0.json.task?.checklist?.[0]?.evidence?.length}`,
  );

  const withEv1 = await post(hub.base, seat, "/task/checklist-toggle", {
    id: cardId,
    index: 1,
    done: true,
    evidence: "hub/routes/cards.mjs verified at ea9493c9",
    by: seatName,
  });
  ok("second item stores exact evidence string", withEv1.status === 200 && withEv1.json.task.checklist[1].evidence === "hub/routes/cards.mjs verified at ea9493c9");

  const refusedPartial = await post(hub.base, seat, "/task/update", {
    id: cardId,
    status: "testing",
    by: seatName,
  });
  ok(
    "partial evidence still 409s naming only the remaining item",
    refusedPartial.status === 409
      && refusedPartial.json.error.includes("update docs")
      && !refusedPartial.json.error.includes("write hub test")
      && !refusedPartial.json.error.includes("update route")
      && refusedPartial.json.missing?.length === 1,
    JSON.stringify(refusedPartial.json),
  );

  const badDrop = await post(hub.base, seat, "/task/checklist-toggle", {
    id: cardId,
    index: 2,
    dropped: "   ",
    by: seatName,
  });
  ok("dropped item without a reason returns 400", badDrop.status === 400, `status=${badDrop.status}`);

  const bothFields = await post(hub.base, seat, "/task/checklist-toggle", {
    id: cardId,
    index: 2,
    evidence: "some proof",
    dropped: "out of scope",
    by: seatName,
  });
  ok("setting both evidence and dropped returns 400", bothFields.status === 400, `status=${bothFields.status}`);

  const dropped2 = await post(hub.base, seat, "/task/checklist-toggle", {
    id: cardId,
    index: 2,
    dropped: "docs unchanged in narrow contract",
    by: seatName,
  });
  ok(
    "dropped item stores reason with done=false and no evidence",
    dropped2.status === 200
      && dropped2.json.task.checklist[2].done === false
      && dropped2.json.task.checklist[2].dropped === "docs unchanged in narrow contract"
      && dropped2.json.task.checklist[2].evidence === undefined,
    JSON.stringify(dropped2.json.task?.checklist?.[2]),
  );

  const allowedSeat = await post(hub.base, seat, "/task/update", {
    id: cardId,
    status: "testing",
    note: "all items evidenced or dropped",
    by: seatName,
  });
  ok("seat move to testing succeeds once every item has evidence or is dropped", allowedSeat.status === 200 && allowedSeat.json.task.status === "testing", JSON.stringify(allowedSeat.json));

  const orchCard = await post(hub.base, orch, "/task", {
    project,
    title: "orch checklisted card",
    status: "doing",
    assignee: orchName,
    by: orchName,
    checklist: ["unfinished item"],
  });
  const orchMove = await post(hub.base, orch, "/task/update", {
    id: orchCard.json.task.id,
    status: "testing",
    note: "orchestrator override",
    by: orchName,
  });
  ok("orchestrator move to testing is unaffected", orchMove.status === 200 && orchMove.json.task.status === "testing", JSON.stringify(orchMove.json));

  const liveId = orchCard.json.task.id;
  const live = { where: "https://demo.example", sha: "a1b2c3d" };
  const mark = { id: liveId, project, live, by: orchName };
  const update = (identity, payload) => post(hub.base, identity, "/task/update", payload);
  assert.equal((await update(orch, mark)).status, 409);
  const closed = await update(orch, { id: liveId, status: "done", drill: "Check billing", note: "already live", by: orchName });
  assert.equal(closed.status, 200);
  assert.equal(closed.json.task.live, undefined);
  assert.equal((await update(null, mark)).status, 401);
  assert.equal((await update(seat, mark)).status, 403);
  assert.equal((await update(orch, { ...mark, project: "elsewhere" })).status, 403);
  for (const invalid of [{ ...live, where: "  " }, { ...live, sha: "unknown" }, null]) {
    assert.equal((await update(orch, { ...mark, live: invalid })).status, 400);
  }
  for (const move of [{}, { status: "done" }]) {
    const refused = await update(orch, { id: liveId, by: orchName, ...move, note: "Live: stale plugin" });
    assert.equal(refused.status, 400);
    assert.match(refused.json.error, /too old.*live field.*trantor card live/i);
  }
  const unchanged = (await get(hub.base, orch, `/card?id=${liveId}`)).json.task;
  assert.deepEqual(unchanged, closed.json.task);
  ok("legacy Live: notes and moves leave done cards untouched", true);
  const verifier = await spawnMcp(hub.base, orchName, { TRANTOR_ORCH: project });
  try {
    const marked = await verifier.call("relay_task_move", { id: liveId, status: "done", live });
    assert.equal(marked.result.structuredContent?.moved, true, JSON.stringify(marked));
  } finally {
    verifier.proc.kill();
  }
  const verified = (await get(hub.base, orch, `/card?id=${liveId}`)).json.task;
  assert.ok(verified.live.at >= closed.json.task.updated);
  assert.deepEqual(verified.live, { ...live, at: verified.live.at });
  assert.deepEqual(verified.history, closed.json.task.history);
  const progress = (await get(hub.base, orch, `/capture/status?project=${project}&cards=${liveId}`)).json.cards[0];
  assert.equal(progress.live, new Date(verified.live.at).toISOString());
  assert.equal(progress.done_at, new Date(verified.history.at(-1).ts).toISOString());
  assert.equal(progress.drill, "Check billing");
  ok("Capture reports the signed project orchestrator's deployment check via MCP", true);

  const cli = (session, ...args) => promisify(execFile)(process.execPath, [join(ROOT, "bin/cli.mjs"), ...args], {
    cwd: dir, env: { ...drillEnv(), HOME: dir, AGENT_BUS_DIR: busDir, RELAY_URL: hub.base, RELAY_SESSION: session, RELAY_PROJECT: project },
  });
  assert.match((await cli(orchName, "--help")).stdout, /trantor card live/);
  const command = ["card", "live", String(liveId), "--where", "production site", "--sha"];
  await assert.rejects(cli(orchName, ...command, "abcdef"), /--sha/);
  await assert.rejects(cli(seatName, ...command, "1234567"), /signed project orchestrator/);
  const result = await cli(orchName, ...command, "1234567", "--note", "Live: verified at 1234567");
  assert.match(result.stdout, /production site.*1234567/);
  const deployed = (await get(hub.base, orch, `/card?id=${liveId}`)).json.task;
  assert.equal(deployed.live.where, "production site");
  assert.equal(deployed.live.sha, "1234567");
  assert.equal(deployed.checked, "Live: verified at 1234567");
  assert.deepEqual(deployed.history, verified.history);
  ok("card live signs as the session and records a structured deployment with its note", true);

  const humanCard = await post(hub.base, owner, "/task", {
    project,
    title: "operator checklisted card",
    status: "doing",
    assignee: "operator",
    by: "operator",
    checklist: ["unfinished item"],
  });
  const humanMove = await post(hub.base, owner, "/task/update", {
    id: humanCard.json.task.id,
    status: "testing",
    note: "operator override",
    by: "operator",
  });
  ok("operator human identity move to testing is unaffected", humanMove.status === 200 && humanMove.json.task.status === "testing", JSON.stringify(humanMove.json));

  const noChecklist = await post(hub.base, orch, "/task", {
    project,
    title: "card without checklist",
    status: "doing",
    assignee: seatName,
    by: orchName,
  });
  ok("zero-checklist card creation is still allowed", noChecklist.status === 200 && noChecklist.json.task.checklist === undefined);
  const noClMove = await post(hub.base, seat, "/task/update", {
    id: noChecklist.json.task.id,
    status: "testing",
    note: "verified at ea9493c9",
    by: seatName,
  });
  ok("card without checklist is unaffected for seat move to testing", noClMove.status === 200 && noClMove.json.task.status === "testing", JSON.stringify(noClMove.json));

  const pgRoundTrip = taskFromRow({
    id: allowedSeat.json.task.id,
    project,
    status: "testing",
    extra: JSON.parse(JSON.stringify(taskExtra(allowedSeat.json.task))),
  });
  ok(
    "PG taskExtra/taskFromRow preserves evidence and dropped",
    pgRoundTrip.checklist[1].evidence === "hub/routes/cards.mjs verified at ea9493c9"
      && pgRoundTrip.checklist[2].dropped === "docs unchanged in narrow contract",
    JSON.stringify(pgRoundTrip.checklist),
  );

  await sleep(1200);
  await hub.stop();
  hub = await startTestHub({
    dir,
    env: { AGENT_BUS_DIR: busDir, RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" },
  });
  const persisted = (await get(hub.base, orch, `/card?id=${liveId}`)).json.task;
  assert.deepEqual(persisted.live, deployed.live);
  const reopened = await update(orch, { id: liveId, status: "doing", by: orchName });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.json.task.live, undefined);
  ok("live survives restart and clears on reopen", true);
  const reloaded = (await get(hub.base, orch, `/card?id=${cardId}`)).json.task;
  ok(
    "evidence and dropped survive hub restart",
    reloaded.checklist[1].evidence === "hub/routes/cards.mjs verified at ea9493c9"
      && reloaded.checklist[2].dropped === "docs unchanged in narrow contract",
    JSON.stringify(reloaded.checklist),
  );
  const slimTasks = (await get(hub.base, orch, `/tasks?project=${project}&fields=slim`)).json.tasks;
  const slim = slimTasks.find((t) => t.id === cardId);
  ok("slim projection counts dropped item as closed in checklistDone", slim?.checklistCount === 3 && slim?.checklistDone === 3, JSON.stringify(slim));

  const mcpDir = mkdtempSync(join(outRoot, "checklist-mcp-"));
  try {
    mcpHub = await startTestHub({ dir: mcpDir });
    const mcp = await spawnMcp(mcpHub.base, seatName, { TRANTOR_SEAT: project });
    mcpProc = mcp.proc;

    const list = await mcp.rpc("tools/list", {});
    const tools = new Map((list?.result?.tools || []).map((t) => [t.name, t]));
    const checkTool = tools.get("relay_task_check");
    ok(
      "relay_task_check schema exposes evidence and dropped",
      !!checkTool?.inputSchema?.properties?.evidence && !!checkTool?.inputSchema?.properties?.dropped,
      JSON.stringify(checkTool?.inputSchema?.properties || {}),
    );

    const added = await mcp.call("relay_task_add", {
      title: "mcp evidence card",
      status: "doing",
      checklist: ["unit tests green", "unused migration"],
    });
    const addText = added?.result?.content?.[0]?.text || "";
    const mcpCardId = Number(addText.match(/card #(\d+)/)?.[1] || 0);
    assert.ok(mcpCardId > 0);

    const oversize = await mcp.call("relay_task_check", {
      id: mcpCardId,
      index: 0,
      evidence: "z".repeat(301),
    });
    ok("relay_task_check rejects >300 char evidence client-side", !!oversize?.error || !!oversize?.result?.isError);

    const refusedMcp = await mcp.call("relay_task_move", {
      id: mcpCardId,
      status: "testing",
      note: "tried early",
    });
    const refusedText = refusedMcp?.result?.content?.[0]?.text || "";
    ok(
      "relay_task_move surfaces 409 refusal naming missing items",
      refusedMcp?.result?.isError === true
        && refusedMcp?.result?.structuredContent?.moved === false
        && refusedText.includes("REFUSED")
        && refusedText.includes("unit tests green")
        && refusedText.includes("unused migration"),
      refusedText,
    );

    const evRes = await mcp.call("relay_task_check", {
      id: mcpCardId,
      index: 0,
      evidence: "test-checklist-evidence 20/20 at ea9493c9",
    });
    ok(
      "relay_task_check ticks with evidence",
      !evRes?.result?.isError && (evRes?.result?.content?.[0]?.text || "").includes("(evidence: test-checklist-evidence 20/20 at ea9493c9)"),
      evRes?.result?.content?.[0]?.text,
    );

    const dropRes = await mcp.call("relay_task_check", {
      id: mcpCardId,
      index: 1,
      dropped: "no schema migration needed",
    });
    ok(
      "relay_task_check closes item as dropped with reason",
      !dropRes?.result?.isError && (dropRes?.result?.content?.[0]?.text || "").includes("(dropped: no schema migration needed)"),
      dropRes?.result?.content?.[0]?.text,
    );

    const boardRes = await mcp.call("relay_board", { card: mcpCardId });
    const boardText = boardRes?.result?.content?.[0]?.text || "";
    ok(
      "relay_board card text shows evidence and dropped next to each item",
      boardText.includes("[x] 0. unit tests green (evidence: test-checklist-evidence 20/20 at ea9493c9)")
        && boardText.includes("[-] 1. unused migration (dropped: no schema migration needed)"),
      boardText,
    );

    const boardTool = tools.get("relay_board");
    const boardSchema = z.fromJSONSchema(boardTool.outputSchema);
    const parsed = boardSchema.safeParse(boardRes?.result?.structuredContent);
    const cl = boardRes?.result?.structuredContent?.card?.checklist || [];
    ok(
      "relay_board structuredContent validates and carries evidence + dropped",
      parsed.success
        && cl[0]?.evidence === "test-checklist-evidence 20/20 at ea9493c9"
        && cl[1]?.dropped === "no schema migration needed",
      JSON.stringify({ success: parsed.success, cl }),
    );

    const movedMcp = await mcp.call("relay_task_move", {
      id: mcpCardId,
      status: "testing",
      note: "verified at ea9493c9",
    });
    ok(
      "relay_task_move to testing succeeds after evidence and dropped",
      !movedMcp?.result?.isError && movedMcp?.result?.structuredContent?.moved === true,
      JSON.stringify(movedMcp?.result),
    );
  } finally {
    if (mcpProc) {
      try { mcpProc.kill(); } catch {}
    }
    if (mcpHub) await mcpHub.stop();
    rmSync(mcpDir, { recursive: true, force: true });
  }
} catch (err) {
  fail++;
  console.log(`  FAIL  suite threw: ${err?.stack || err}`);
} finally {
  if (hub) await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
