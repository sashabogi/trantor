#!/usr/bin/env node
// #12140: crew commands from the phone and the crew roster on an enforce hub —
// role gate (write 403, approver 200), spec validation, claude/--all refusals, claim payload,
// crew ack (done|failed + ANSI-stripped output tail, status never "delivered"), roster
// keyed on the signer's identity name.
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestHub } from "../lib/test-hub.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${detail}`); } };

async function sFetch(base, id, method, path, bodyObj) {
  const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  const hdrs = signRequest({ pubkey: id.pubkey, privkey: id.privkey }, { method, path, body });
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...hdrs }, body });
  let json = {}; try { json = await r.json(); } catch {}
  return { status: r.status, json };
}

console.log("# hub crew command + roster (#12140)");

const dir = mkdtempSync(join(tmpdir(), "trantor-12140-"));
mkdirSync(join(dir, ".agent-bus"), { recursive: true });
const env = {
  AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_HOST: "127.0.0.1",
  RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_OVERSEER_TICK_MS: "600000",
};
const hub = await startTestHub({ dir, env });
try {
  const base = hub.base;
  const owner = generate();   // the desktop relay's key
  const phone = generate();   // projA approver, like the real companion (#12113)
  const writer = generate();  // projA write-only
  const own = await sFetch(base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  ok("owner enrolled", own.status < 400, `status ${own.status}`);
  const invP = await sFetch(base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "approver" }], ttlSec: 60, kind: "human" });
  const regP = await sFetch(base, phone, "POST", "/enroll", { token: invP.json.token || "", name: "phone", kind: "human" });
  ok("phone enrolled as projA approver", regP.status < 400, `status ${regP.status}`);
  const invW = await sFetch(base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "write" }], ttlSec: 60, kind: "agent" });
  const regW = await sFetch(base, writer, "POST", "/enroll", { token: invW.json.token || "", name: "writerA", kind: "agent" });
  ok("projA writer enrolled", regW.status < 400, `status ${regW.status}`);

  // ---- role gate --------------------------------------------------------------
  let r = await sFetch(base, writer, "POST", "/crew/command", { project: "projA", action: "up", seats: ["glm"] });
  ok("write-only key cannot queue a crew command", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["glm"], _op: "op-up-glm" });
  ok("approver queues up glm", r.status === 200 && r.json.status === "queued" && r.json.id > 0, JSON.stringify(r.json));
  const upId = r.json.id;
  const dup = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["glm"], _op: "op-up-glm" });
  ok("_op replay returns the same id", dup.json.id === upId, JSON.stringify(dup.json));
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projB", action: "up", seats: ["glm"] });
  ok("projA approver cannot drive projB's crew", r.status === 403, `status ${r.status}`);

  // ---- validation and refusals -------------------------------------------------
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "bounce", seats: ["glm"] });
  ok("unknown action is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["BAD SPEC!!"] });
  ok("invalid spec is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["a", "b", "c", "d", "e", "f", "g"] });
  ok("more than 6 seats is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["claude"] });
  ok("the claude seat is refused with the quota reason",
    r.status === 400 && String(r.json.error || "").includes("Claude quota"), JSON.stringify(r.json));
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["claude:projA"] });
  ok("claude with a project suffix is refused too", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["claude-2"] });
  ok("a numbered claude seat is refused too", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "down", seats: ["--all"] });
  ok("--all as a seat is refused", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "swap", from: "glm", to: "--all" });
  ok("--all as a swap target is refused", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: [] });
  ok("up with no seats is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "swap", from: "glm" });
  ok("swap without to is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { action: "up", seats: ["glm"] });
  ok("missing project is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["kimi-10:trantor", "codex-8"] });
  ok("agent:project specs and multiple seats queue", r.status === 200, JSON.stringify(r.json));

  // ---- claim carries the crew payload ------------------------------------------
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: upId, host: "mac" });
  ok("claim carries kind crew with action and seats",
    r.status === 200 && r.json.prompt?.kind === "crew" && r.json.prompt.action === "up"
    && JSON.stringify(r.json.prompt.seats) === '["glm"]' && r.json.prompt.text === "up glm", JSON.stringify(r.json.prompt));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${upId}`);
  ok("while claimed the phone reads status claimed", r.json.status === "claimed", JSON.stringify(r.json));

  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "swap", from: "glm", to: "kimi", _op: "op-swap" });
  const swapId = r.json.id;
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: swapId, host: "mac" });
  ok("swap claim carries from and to with the summary text",
    r.json.prompt?.from === "glm" && r.json.prompt.to === "kimi" && r.json.prompt.text === "swap glm kimi", JSON.stringify(r.json.prompt));

  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "down", seats: [], _op: "op-down-all" });
  const downId = r.json.id;
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: downId, host: "mac" });
  ok("down with an empty list means the whole project",
    r.json.prompt?.action === "down" && JSON.stringify(r.json.prompt.seats) === "[]" && r.json.prompt.text === "down projA", JSON.stringify(r.json.prompt));

  // ---- crew ack: done|failed with the output tail -------------------------------
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: upId, outcome: "delivered" });
  ok("crew ack rejects the delivered outcome", r.status === 400, `status ${r.status}`);
  const noisy = "\x1b[32m✓\x1b[0m crew up: glm (window 3)\n" + "x".repeat(3000);
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: upId, outcome: "done", output: noisy });
  ok("crew ack done lands with status done", r.status === 200 && r.json.status === "done", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${upId}`);
  ok("phone reads done with the ANSI-stripped 2000-char tail",
    r.json.status === "done" && r.json.outcome === "done" && r.json.output?.length === 2000
    && !r.json.output.includes("\x1b") && r.json.output.endsWith("xxx"),
    JSON.stringify({ status: r.json.status, len: r.json.output?.length }));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: upId, outcome: "done" });
  ok("re-acking a terminal crew prompt is 409", r.status === 409, `status ${r.status}`);

  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: downId, outcome: "failed", output: "spawn failed: no window", error: "exit 1" });
  ok("crew ack failed lands with the error kept", r.status === 200 && r.json.status === "failed", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${downId}`);
  ok("phone reads failed with output and error",
    r.json.status === "failed" && r.json.outcome === "failed" && r.json.output === "spawn failed: no window" && r.json.error === "exit 1", JSON.stringify(r.json));

  // ---- audit ---------------------------------------------------------------------
  r = await sFetch(base, owner, "GET", "/events?project=projA&type=chat.prompt.queued&limit=2000");
  const crewEv = (r.json.events || []).find(e => e.promptId === upId);
  ok("queueing is audited with kind and action", crewEv?.kind === "crew" && crewEv.action === "up" && crewEv.text === "up glm", JSON.stringify(crewEv));

  // ---- project start ------------------------------------------------------------
  r = await sFetch(base, writer, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask" });
  ok("write-only key cannot start a project", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "bypass" });
  ok("phone cannot escalate a project start to bypass", r.status === 403, JSON.stringify(r));
  r = await sFetch(base, owner, "POST", "/project/start", { project: "bad/name", machine: "remotehost", permissions: "ask" });
  ok("invalid project name is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "Bad Label!", permissions: "ask" });
  ok("invalid target machine is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", brief: "brief", source: "https://example/repo" });
  ok("brief and source together are 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", source: "--upload-pack=bad" });
  ok("flag-like source is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", brief: "x".repeat(2 * 1024 * 1024 + 1) });
  ok("a brief over 2 MiB is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", brief: "Build the phone project", adopt: false, ownPermissions: true, _op: "op-start" });
  const startId = r.json.id;
  ok("approver queues an ask-only project start", r.status === 200 && r.json.status === "queued" && r.json.project === "projA" && startId > 0, JSON.stringify(r.json));
  const startDup = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", brief: "Build the phone project", adopt: false, ownPermissions: true, _op: "op-start" });
  ok("project start _op replay returns the same id", startDup.json.id === startId, JSON.stringify(startDup.json));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: startId, host: "mac", machine: "elsewhere" });
  ok("project start is claimable only by its target machine", r.status === 409, `status ${r.status}`);
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: startId, host: "mac", machine: "remotehost" });
  ok("a phone cannot ask for the project's own permission level", !("ownPermissions" in r.json.prompt), JSON.stringify(r.json));
  ok("project start claim carries the validated genesis payload",
    r.status === 200 && r.json.prompt?.kind === "crew" && r.json.prompt.action === "start"
    && r.json.prompt.permissions === "ask" && r.json.prompt.brief === "Build the phone project"
    && r.json.prompt.adopt === false && r.json.prompt.machine === "remotehost", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${startId}`);
  ok("phone polls project start through CrewCommandStatus", r.status === 200 && r.json.id === startId && r.json.status === "claimed", JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { id: startId, host: "mac", outcome: "done", output: "created and opened" });
  ok("project start accepts a crew done ack", r.status === 200 && r.json.status === "done", JSON.stringify(r.json));
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", source: "https://example/repo", adopt: true });
  const sourceStartId = r.json.id;
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: sourceStartId, host: "mac", machine: "remotehost" });
  ok("source and adopt survive the project start claim", r.json.prompt?.source === "https://example/repo" && r.json.prompt.adopt === true, JSON.stringify(r.json));

  // ---- existing project start ---------------------------------------------------
  const unsigned = await fetch(`${base}/project/start`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "projA", machine: "remotehost", permissions: "ask", existing: true }) });
  ok("unsigned existing project start is 401", unsigned.status === 401, `status ${unsigned.status}`);
  r = await sFetch(base, writer, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", existing: true });
  ok("write-only key cannot start an existing project", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "bypass", existing: true });
  ok("existing project start refuses bypass", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, owner, "POST", "/project/start", { project: "unknown", machine: "remotehost", permissions: "ask", existing: true });
  ok("unregistered existing project is 404", r.status === 404, JSON.stringify(r));
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", existing: true, brief: "not creation" });
  ok("existing project start refuses a brief", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", existing: true, source: "https://example/repo" });
  ok("existing project start refuses a source", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", existing: "yes" });
  ok("existing must be boolean", r.status === 400, `status ${r.status}`);

  const enrollSession = async name => {
    const id = generate();
    await sFetch(base, id, "POST", "/enroll", { name, kind: "agent" });
    return id;
  };
  const oldSeat = await enrollSession("old-seat:projA"), orch = await enrollSession("orch:projA");
  r = await sFetch(base, oldSeat, "POST", "/register", { session: "old-seat:projA", project: "projA", kind: "agent", machine: "remotehost" });
  ok("a registered project can be targeted without a live orchestrator", r.status === 200, `status ${r.status}`);
  r = await sFetch(base, phone, "GET", "/projects");
  const absentProject = (r.json.projects || []).find(p => p.project === "projA");
  ok("projects reports an absent orchestrator additively", absentProject?.orchestrator?.state === "absent"
    && absentProject.orchestrator.session === "" && absentProject.orchestrator.lastSeen === 0, JSON.stringify(absentProject?.orchestrator));
  r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "answer once the session is up" });
  const queuedChatId = r.json.id;
  ok("chat queues before the existing session starts", r.status === 200 && queuedChatId > 0, JSON.stringify(r));
  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", existing: true, _op: "op-open-existing" });
  const existingStartId = r.json.id;
  ok("registered existing project start queues", r.status === 200 && r.json.status === "queued" && existingStartId > 0, JSON.stringify(r));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: existingStartId, host: "mac", machine: "remotehost" });
  ok("existing start claim carries only the open-existing payload", r.status === 200 && r.json.prompt?.existing === true
    && r.json.prompt.action === "start" && r.json.prompt.permissions === "ask" && r.json.prompt.text === "open projA"
    && r.json.prompt.brief === undefined && r.json.prompt.source === undefined, JSON.stringify(r.json.prompt));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { id: existingStartId, host: "mac", outcome: "done", output: "opened existing" });
  ok("existing project start completes through the same ack", r.status === 200 && r.json.status === "done", JSON.stringify(r));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${existingStartId}`);
  ok("phone polls existing start completion", r.json.status === "done" && r.json.output === "opened existing", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${queuedChatId}`);
  ok("starting the command does not consume the queued chat", r.json.status === "queued", JSON.stringify(r.json));

  r = await sFetch(base, orch, "POST", "/register", { session: "orch:projA", project: "projA", kind: "orch", machine: "remotehost", phase: "working", status: "working" });
  ok("orchestrator presence registers on its machine", r.status === 200, `status ${r.status}`);
  r = await sFetch(base, phone, "GET", "/projects");
  const runningProject = (r.json.projects || []).find(p => p.project === "projA");
  ok("projects reports running orchestrator session, machine and lastSeen", runningProject?.orchestrator?.state === "running"
    && runningProject.orchestrator.session === "orch:projA" && runningProject.orchestrator.machine === "remotehost"
    && runningProject.orchestrator.lastSeen > 0, JSON.stringify(runningProject?.orchestrator));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: queuedChatId, host: "mac", machine: "remotehost" });
  ok("queued chat is claimable once the orchestrator is up", r.status === 200 && r.json.prompt?.text === "answer once the session is up", JSON.stringify(r));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { id: queuedChatId, host: "mac", outcome: "delivered" });
  ok("queued chat is delivered once", r.status === 200 && r.json.status === "delivered", JSON.stringify(r));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: queuedChatId, host: "mac", machine: "remotehost" });
  ok("delivered chat cannot be claimed again", r.status === 409, `status ${r.status}`);

  r = await sFetch(base, phone, "POST", "/project/start", { project: "projA", machine: "remotehost", permissions: "ask", existing: true });
  ok("live orchestrator returns completed already-running without queueing", r.status === 200 && r.json.id === 0
    && r.json.status === "done" && r.json.outcome === "done" && r.json.output === "already running"
    && r.json.session === "orch:projA" && r.json.machine === "remotehost" && r.json.lastSeen > 0, JSON.stringify(r));
  r = await sFetch(base, orch, "POST", "/register", { session: "orch:projA", project: "projA", kind: "orch", machine: "remotehost", phase: "idle", status: "idle" });
  r = await sFetch(base, phone, "GET", "/projects");
  const idleProject = (r.json.projects || []).find(p => p.project === "projA");
  ok("a live idle orchestrator is distinct from running", idleProject?.orchestrator?.state === "idle", JSON.stringify(idleProject?.orchestrator));

  // ---- roster ---------------------------------------------------------------------
  r = await sFetch(base, phone, "POST", "/crew/roster", { machine: "mac", seats: [] });
  ok("a non-owner cannot publish a roster", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, owner, "POST", "/crew/roster", {
    projects: ["projA", "bad/name", "projA"],
    seats: [
      { agent: "glm", spec: "glm:zai-coding-plan", label: "GLM 4.6", plan: "sub", metered: false, available: true },
      { agent: "kimi", spec: "--all", label: "Kimi K2", plan: "api", metered: true, available: false, reason: "balance low" },
    ],
  });
  ok("owner publishes the roster under the signer's name when the body names no machine",
    r.status === 200 && r.json.machine === "owner" && r.json.seats === 2 && r.json.projects === 1, JSON.stringify(r.json));
  {
    const g = await sFetch(base, phone, "GET", "/crew/roster");
    const seats = g.json.machines?.[0]?.seats || [];
    ok("the roster keeps a valid launch spec and drops an invalid one",
      seats.find(x => x.agent === "glm")?.spec === "glm:zai-coding-plan" && seats.find(x => x.agent === "kimi")?.spec === "",
      JSON.stringify(seats));
  }
  r = await sFetch(base, phone, "GET", "/crew/roster");
  const machines = r.json.machines || [];
  const row = machines.find(m => m.machine === "owner");
  ok("GET returns the machines envelope keyed on the signer",
    r.status === 200 && machines.length === 1 && row && !machines.some(m => m.machine === "mac-a"), JSON.stringify(machines.map(m => m.machine)));
  ok("the roster row carries updatedAt, local projects and seats with reason",
    row?.updatedAt > 0 && JSON.stringify(row.projects) === '["projA"]' && row.seats?.length === 2
    && row.seats[0].agent === "glm" && row.seats[0].available === true
    && row.seats[1].reason === "balance low" && row.seats[1].metered === true, JSON.stringify(row));

  // ---- #13918: machine-addressed rows and per-machine rosters ----------------------
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["glm"], machine: "Bad Label!" });
  ok("an invalid machine label on a command is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["glm"], machine: "remotehost" });
  const mId = r.json.id;
  ok("a command with a machine queues", r.status === 200 && mId > 0, JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
  ok("the prompt view returns the machine", (r.json.prompts || []).find(p => p.id === mId)?.machine === "remotehost", JSON.stringify(r));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: mId, host: "mac", machine: "mac-a" });
  ok("a claim naming another machine is 409", r.status === 409, `status ${r.status}`);
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: mId, host: "mac" });
  ok("a claim naming no machine is 409 on a labelled row", r.status === 409, `status ${r.status}`);
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: mId, host: "nc", machine: "remotehost" });
  ok("the matching machine claims with 200 and sees machine in the view",
    r.status === 200 && r.json.prompt?.machine === "remotehost", JSON.stringify(r.json));
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "up", seats: ["glm"] });
  const uId = r.json.id;
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: uId, host: "mac", machine: "mac-a" });
  ok("a row with no machine claims as before, with or without a machine label", r.status === 200 && !("machine" in r.json.prompt), JSON.stringify(r.json));

  r = await sFetch(base, owner, "POST", "/crew/roster", { machine: "Bad Label!", seats: [] });
  ok("an invalid machine label on a roster is 400", r.status === 400, `status ${r.status}`);
  await sFetch(base, owner, "POST", "/crew/roster", { machine: "mac-a", seats: [{ agent: "glm", available: true }] });
  await sFetch(base, owner, "POST", "/crew/roster", { machine: "remotehost", seats: [{ agent: "kimi", available: true }, { agent: "codex", available: true }] });
  r = await sFetch(base, phone, "GET", "/crew/roster");
  const byM = Object.fromEntries((r.json.machines || []).map(m => [m.machine, m]));
  ok("two machines on one owner key keep separate rosters, each carrying its machine",
    byM["mac-a"]?.seats.length === 1 && byM["remotehost"]?.seats.length === 2 && byM["remotehost"].machine === "remotehost", JSON.stringify(Object.keys(byM)));

  // ---- #14923: no untargeted crew command while more than one roster is fresh ----------
  const untargeted = async () => ((await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued")).json.prompts || [])
    .filter(p => p.kind === "crew" && !p.machine).length;
  const before = await untargeted();
  for (const action of ["up", "down", "swap"]) {
    const fields = action === "swap" ? { from: "glm", to: "kimi" } : action === "up" ? { seats: ["glm"] } : {};
    r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action, ...fields });
    ok(`an untargeted ${action} is 409 while several machines answer`, r.status === 409 && /name the machine/.test(r.json.error || ""), JSON.stringify(r));
  }
  ok("the refused commands queued nothing untargeted", await untargeted() === before, `before ${before}`);
  r = await sFetch(base, phone, "POST", "/crew/command", { project: "projA", action: "down", machine: "remotehost" });
  ok("a targeted down still queues while several machines answer", r.status === 200 && r.json.id > 0, JSON.stringify(r.json));
} finally {
  await hub.stop();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
