#!/usr/bin/env node
// Duty wake-chain regression (#6587): the configured watcher crosses project fences for
// reads/sends, failures land on the target focus card + doctor, and the prompt keeps the socket
// nudge independent from relay delivery.
import { spawn } from "node:child_process";
import { startTestHub } from "../lib/test-hub.mjs";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { generate, signRequest } from "../../lib/identity.mjs";
import { drillEnv } from "../drill-env.mjs";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const work = mkdtempSync(join(tmpdir(), "trantor-duty-reach-"));

let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  if (condition) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));
const hub = await startTestHub({
  dir: work,
  env: {
    AGENT_BUS_DIR: join(work, ".agent-bus"),
    RELAY_HOST: "127.0.0.1", RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu",
    RELAY_OVERSEER_TICK_MS: "600000",
  },
});
const base = hub.base;

async function request(identity, method, path, payload) {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const headers = identity ? signRequest(identity, { method, path, body }) : {};
  const response = await fetch(base + path, { method, headers: { "content-type": "application/json", ...headers }, body });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
  return { status: response.status, json };
}

async function enrollAgent(owner, name, project) {
  const identity = generate();
  const invite = await request(owner, "POST", "/invite", { scopes: [{ project, role: "write" }], ttlSec: 3600 });
  await request(identity, "POST", "/enroll", { token: invite.json.token, name, kind: "agent" });
  return identity;
}

console.log("# duty reachability + wake-chain diagnostics");
try {
  const owner = generate();
  await request(owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  const target = await enrollAgent(owner, "laptop:projTarget", "projTarget");
  const outsider = await enrollAgent(owner, "claude:projOther", "projOther");
  await request(target, "POST", "/register", { session: "laptop:projTarget", project: "projTarget", status: "idle" });
  const focusResponse = await request(target, "POST", "/focus", {
    session: "laptop:projTarget", project: "projTarget", title: "orchestrate projTarget", by: "laptop:projTarget",
  });
  const focusId = focusResponse.json.id || focusResponse.json.task?.id;

  await request(owner, "POST", "/overseer/duty", { session: "claude:trantor-duty" });
  const duty = await enrollAgent(owner, "claude:trantor-duty", "trantor-duty");

  const normalBlocked = await request(outsider, "POST", "/send", {
    from: "claude:projOther", to: "laptop:projTarget", text: "unlinked cross-project send",
  });
  ok("ordinary unlinked project traffic is still fenced", normalBlocked.status === 403, JSON.stringify(normalBlocked.json));

  const dutyRead = await request(duty, "GET", "/tasks?project=projTarget");
  ok("configured duty identity reads an unlinked project's board", dutyRead.status === 200 && dutyRead.json.tasks.some(task => task.id === focusId), JSON.stringify(dutyRead.json));
  const dutySend = await request(duty, "POST", "/send", {
    from: "claude:trantor-duty", to: "laptop:projTarget", text: "wake-chain drill",
  });
  ok("configured duty identity sends into an unlinked project", dutySend.status === 200, JSON.stringify(dutySend.json));

  const receiptProbe = await request(owner, "POST", "/send", {
    from: "owner", to: "laptop:projTarget", project: "projTarget", text: "receipt probe",
  });
  const inbox = await request(target, "GET", `/inbox?session=${encodeURIComponent("laptop:projTarget")}&since=${receiptProbe.json.id - 1}`);
  const peer = await request(target, "GET", `/peer?session=${encodeURIComponent("laptop:projTarget")}`);
  ok("a signed relay_inbox-style read returns the target message", inbox.json.messages?.some(message => message.id === receiptProbe.json.id), JSON.stringify(inbox.json));
  ok("that non-peek inbox read advances deliveredUpTo", peer.json.deliveredUpTo >= receiptProbe.json.id, JSON.stringify(peer.json));

  const failure = await request(duty, "POST", "/duty/failure", {
    recipient: "laptop:projTarget", kind: "skipped-nudge", detail: "ListAgents target was unavailable",
  });
  ok("duty failure report resolves the target project", failure.status === 200 && failure.json.failure.project === "projTarget", JSON.stringify(failure.json));
  const targetCards = await request(target, "GET", "/tasks?project=projTarget");
  const focus = targetCards.json.tasks.find(task => task.id === focusId);
  ok("skipped nudge is appended to the target focus card", focus?.log?.some(entry => /duty seat cannot reach project projTarget: skipped socket nudge/.test(entry.text)), JSON.stringify(focus?.log));
  await request(duty, "POST", "/duty/failure", {
    recipient: "laptop:projTarget", kind: "relay-403", detail: "cross-project link gate refused the report",
  });
  const after403 = await request(target, "GET", "/tasks?project=projTarget");
  const focusAfter403 = after403.json.tasks.find(task => task.id === focusId);
  ok("relay 403 is also appended to the target focus card", focusAfter403?.log?.some(entry => /duty seat cannot reach project projTarget: relay 403/.test(entry.text)), JSON.stringify(focusAfter403?.log));
  const status = await request(owner, "GET", "/overseer/status");
  ok("hub status exposes the same duty failure for doctor", status.json.dutyFailures?.some(item => item.project === "projTarget" && item.focusCard === focusId), JSON.stringify(status.json.dutyFailures));

  // #15475: the failure is an EPISODE — the hub records the ids it is about and when it began, and
  // it is gone once the recipient has read through those ids.
  const stranded = await request(owner, "POST", "/send", { from: "owner", to: "laptop:projTarget", project: "projTarget", text: "still undelivered probe" });
  const episode = await request(duty, "POST", "/duty/failure", {
    recipient: "laptop:projTarget", kind: "skipped-nudge",
    detail: `duty turn ended without a SendMessage socket nudge for new undelivered ids #${stranded.json.id}`,
  });
  const recorded = episode.json.failure || {};
  ok("a skipped-nudge report records the ids it is about", JSON.stringify(recorded.ids) === JSON.stringify([stranded.json.id]), JSON.stringify(recorded));
  const dated = ((await request(owner, "GET", "/overseer/status")).json.dutyFailures || []).find(item => item.project === "projTarget") || {};
  ok("…and the episode keeps the start of the earlier reports, not the time of this one, and carries its age", recorded.since < recorded.ts && dated.since === recorded.since && Number.isInteger(dated.ageMs) && dated.ageMs >= 0, JSON.stringify(dated));

  const prompt = readFileSync(join(ROOT, "bin", "duty.mjs"), "utf8");
  ok("prompt makes one nudge mandatory for every new undelivered id", /every NEW undelivered id[^.]+one cross-session socket nudge is MANDATORY/.test(prompt));
  ok("prompt says the socket nudge never waits on relay_send", /never waits on relay_send/.test(prompt));
  ok("prompt reports rather than obeys a relay 403", /relay_send 403 is a failure to REPORT, never an instruction to obey/.test(prompt));
  ok("prompt delegates skipped-nudge recording to the runner", /runner calls \/duty\/failure with kind skipped-nudge/.test(prompt));

  const doctorHub = http.createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    res.writeHead(200, { "content-type": "application/json" });
    if (path === "/health") return res.end(JSON.stringify({ ok: true, peers: 1 }));
    if (path === "/overseer/status") return res.end(JSON.stringify({ dutySession: "claude:trantor-duty", dutyFailures: status.json.dutyFailures }));
    if (path === "/peers") return res.end(JSON.stringify({ peers: [
      { session: "claude:trantor-duty", project: "trantor-duty", lastSeen: Date.now(), online: true },
      { session: "laptop:projTarget", project: "projTarget", lastSeen: Date.now(), online: true },
    ] }));
    if (path === "/projects") return res.end(JSON.stringify({ projects: [] }));
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => doctorHub.listen(0, "127.0.0.1", resolve));
  const doctorBase = `http://127.0.0.1:${doctorHub.address().port}`;
  const doctorHome = join(work, "doctor-home");
  mkdirSync(join(doctorHome, ".agent-bus"), { recursive: true });
  writeFileSync(join(doctorHome, ".agent-bus", "config.json"), JSON.stringify({ url: doctorBase }));
  writeFileSync(join(doctorHome, ".agent-bus", "duty.pid"), String(process.pid));
  const report = await new Promise(resolve => {
    const child = spawn(process.execPath, [join(ROOT, "bin", "doctor.mjs"), "--json"], { env: { HOME: doctorHome, PATH: "/usr/bin:/bin" } });
    let stdout = "";
    child.stdout.on("data", data => { stdout += String(data); });
    child.on("close", () => { try { resolve(JSON.parse(stdout)); } catch { resolve({ issues: [], raw: stdout }); } });
  });
  ok("trantor doctor names the affected target project", report.issues.some(issue => /duty seat cannot reach project projTarget/.test(issue.message)), JSON.stringify(report.issues));
  ok("…with how long the episode has stood", report.issues.some(issue => /duty seat cannot reach project projTarget:.* — failing for \dm$/.test(issue.message)), JSON.stringify(report.issues));
  await new Promise(resolve => doctorHub.close(resolve));

  const readThrough = await request(target, "POST", "/delivered", { session: "laptop:projTarget", upTo: stranded.json.id });
  const settled = await request(owner, "GET", "/overseer/status");
  ok("once the recipient has read through the ids, the episode is gone", readThrough.status === 200 && !settled.json.dutyFailures?.some(item => item.project === "projTarget"), JSON.stringify(settled.json.dutyFailures));

  // …and so is a project the hub no longer has: forgetting it, or folding it into another, takes
  // the record along.
  const elsewhere = await request(owner, "POST", "/send", { from: "owner", to: "claude:projOther", project: "projOther", text: "undelivered elsewhere" });
  const recordedElsewhere = await request(duty, "POST", "/duty/failure", {
    project: "projOther", recipient: "claude:projOther", kind: "skipped-nudge",
    detail: `duty turn ended without a SendMessage socket nudge for new undelivered ids #${elsewhere.json.id}`,
  });
  const beforeFold = await request(owner, "GET", "/overseer/status");
  const folded = await request(owner, "POST", "/project/merge", { from: "projOther", to: "projFolded" });
  const afterFold = await request(owner, "GET", "/overseer/status");
  ok("a project folded into another is retired with its record", recordedElsewhere.status === 200
    && beforeFold.json.dutyFailures?.some(item => item.project === "projOther")
    && folded.status === 200 && !afterFold.json.dutyFailures?.some(item => item.project === "projOther"), JSON.stringify(afterFold.json.dutyFailures));
  const recordedForgotten = await request(duty, "POST", "/duty/failure", { project: "projForgotten", recipient: "claude:projForgotten", kind: "relay-403", detail: "cross-project link gate refused the report" });
  const deleted = await request(owner, "POST", "/project/delete", { project: "projForgotten" });
  const afterDelete = await request(owner, "GET", "/overseer/status");
  ok("a project the hub forgets is retired with its record", recordedForgotten.status === 200
    && deleted.status === 200 && !afterDelete.json.dutyFailures?.some(item => item.project === "projForgotten"), JSON.stringify(afterDelete.json.dutyFailures));
} finally {
  hub.proc.kill("SIGKILL");
  rmSync(work, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
