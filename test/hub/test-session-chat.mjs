#!/usr/bin/env node
// Chat mirror and prompt queue: scoped delivery, restart, attachments and ask notifications.
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { createSessionRuntime } from "../../hub/routes/session.mjs";
import { createNotifier } from "../../hub/notifier.mjs";
import { createNeedsYouRuntime } from "../../hub/routes/needs-you.mjs";
import { createLiveActivities } from "../../hub/live-activities.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${detail}`); } };

async function sFetch(base, id, method, path, bodyObj) {
  const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  const hdrs = signRequest({ pubkey: id.pubkey, privkey: id.privkey }, { method, path, body });
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...hdrs }, body });
  let json = {}; try { json = await r.json(); } catch {}
  return { status: r.status, json };
}
// deliberately unsigned: the cap must fire before authentication even looks at the request
async function rawFetch(base, method, path, bodyStr) {
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json" }, body: bodyStr });
  let json = {}; try { json = await r.json(); } catch {}
  return { status: r.status, json };
}
async function openStream(base, id, session, audience = "") {
  const path = `/stream?session=${encodeURIComponent(session)}&events=1${audience}`;
  const ac = new AbortController();
  const r = await fetch(base + path, { headers: signRequest({ pubkey: id.pubkey, privkey: id.privkey }, { method: "GET", path }), signal: ac.signal });
  const s = { status: r.status, buf: "", close: () => ac.abort() };
  if (r.ok) (async () => {
    const dec = new TextDecoder();
    try { for await (const chunk of r.body) s.buf += dec.decode(chunk, { stream: true }); } catch {}
  })();
  return s;
}
const turn = (idx, text, role = "assistant") => ({ idx, role, blocks: [{ kind: "text", text }] });

console.log("# hub session chat mirror + prompt queue (#12129)");

const dir = mkdtempSync(join(tmpdir(), "trantor-12129-"));
mkdirSync(join(dir, ".agent-bus"), { recursive: true });
const env = {
  AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_HOST: "127.0.0.1",
  RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_OVERSEER_TICK_MS: "600000",
};
let hub = await startTestHub({ dir, ticks: true, env });
try {
  let base = hub.base;
  const owner = generate();   // the desktop relay's key
  const phone = generate();   // approver role, like the real companion (#12113)
  const reader = generate();  // projA read-only
  const own = await sFetch(base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  ok("owner enrolled", own.status < 400, `status ${own.status}`);
  const invP = await sFetch(base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "approver" }], ttlSec: 60, kind: "human" });
  const regP = await sFetch(base, phone, "POST", "/enroll", { token: invP.json.token || "", name: "phone", kind: "human" });
  ok("phone enrolled as projA approver", regP.status < 400 && (regP.json.scopes || []).some(s => s.role === "approver"), `status ${regP.status}`);
  const invR = await sFetch(base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "read" }], ttlSec: 60, kind: "human" });
  const regR = await sFetch(base, reader, "POST", "/enroll", { token: invR.json.token || "", name: "readerA", kind: "human" });
  ok("projA reader enrolled", regR.status < 400, `status ${regR.status}`);

  // ---- chat mirror: delta merge by idx --------------------------------------
  const pendingPrompt = { id: "permission-1", kind: "permission", title: "Allow this command?", text: "Run the test command",
    options: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }], answerable: true, since: 1796774000000 };
  let r = await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s1", total: 3,
    turns: [turn(0, "ask", "user"), turn(1, "thinking"), turn(2, "partial answer")], prompt: pendingPrompt, meta: { blocked: true } });
  ok("publish answers ok with have=3", r.status === 200 && r.json.have === 3, JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", "/session/chat?project=projA&after=0");
  ok("GET after=0 returns turns 1 and 2 only", r.status === 200 && r.json.turns.length === 2 && r.json.turns[0].idx === 1, JSON.stringify(r.json.turns?.map(t => t.idx)));
  ok("GET returns the generic pending prompt and blocked metadata",
    JSON.stringify(r.json.prompt) === JSON.stringify(pendingPrompt) && r.json.meta?.blocked === true, JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s1", total: 3, turns: [],
    prompt: { ...pendingPrompt, text: "x".repeat(2001) } });
  r = await sFetch(base, phone, "GET", "/session/chat?project=projA");
  ok("generic prompt text is capped at 2000 characters", r.json.prompt?.text?.length === 2000, String(r.json.prompt?.text?.length));
  r = await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s1", total: 3, turns: [], prompt: null, meta: { blocked: false } });
  r = await sFetch(base, phone, "GET", "/session/chat?project=projA");
  ok("a null prompt clears the mirror and blocked metadata round-trips false", r.json.prompt === null && r.json.meta?.blocked === false, JSON.stringify(r.json));
  // the last turn grew and a new one landed: resend from the lowest changed idx
  r = await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s1", total: 4, turns: [turn(2, "FULL answer"), turn(3, "follow-up", "user")], meta: { working: true, model: "claude", context: 0.4 } });
  ok("delta merge answers have=4", r.status === 200 && r.json.have === 4, JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", "/session/chat?project=projA");
  const byIdx = Object.fromEntries((r.json.turns || []).map(t => [t.idx, t.blocks?.[0]?.text]));
  ok("turn 2 replaced by idx, turn 3 appended, older turns intact",
    byIdx[0] === "ask" && byIdx[1] === "thinking" && byIdx[2] === "FULL answer" && byIdx[3] === "follow-up", JSON.stringify(byIdx));
  ok("meta rides the mirror", r.json.meta?.working === true && r.json.meta?.model === "claude", JSON.stringify(r.json.meta));
  // idempotent re-send of the same window changes nothing
  r = await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s1", total: 4, turns: [turn(2, "FULL answer"), turn(3, "follow-up", "user")] });
  ok("re-send is idempotent (have stays 4)", r.json.have === 4, JSON.stringify(r.json));
  // a different session resets the project's mirror
  r = await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 1, turns: [turn(0, "fresh session", "user")] });
  ok("session switch resets have to 1", r.json.have === 1, JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", "/session/chat?project=projA");
  ok("mirror holds only the new session's turns", r.json.turns.length === 1 && r.json.turns[0].idx === 0 && r.json.session === "s2", JSON.stringify(r.json.turns?.map(t => t.idx)));

  for (const agent of ["claude", "codex"]) {
    await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: `agent-${agent}`, total: 0, turns: [], meta: { agent, model: "" } });
    const mirrored = await sFetch(base, phone, "GET", "/session/chat?project=projA");
    ok(`phone mirror follows ${agent} before its model arrives`, mirrored.json.meta?.agent === agent && mirrored.json.meta?.model === "", JSON.stringify(mirrored.json.meta));
  }
  await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 0, turns: [], meta: { model: "legacy-model" } });
  const legacy = await sFetch(base, phone, "GET", "/session/chat?project=projA");
  ok("older desktop metadata stays valid without retaining the previous agent", legacy.json.meta?.agent === undefined && legacy.json.meta?.model === "legacy-model", JSON.stringify(legacy.json.meta));

  // ---- a prompt that must survive the restart -------------------------------
  r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "restart probe", _op: "op-restart-probe" });
  ok("prompt queued by phone approver", r.status === 200 && r.json.status === "queued" && r.json.id > 0, JSON.stringify(r.json));
  const probeId = r.json.id;
  const dup = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "restart probe", _op: "op-restart-probe" });
  ok("_op replay returns the same id, no double queue", dup.json.id === probeId, JSON.stringify(dup.json));
  await hub.tick("persist");

  // ---- restart: chat mirror is memory-only, the queue is not -----------------
  await hub.stop();
  // #12920: a row persisted before answers[] shipped has top-level picks/other and no answers —
  // the queue view must derive the one entry from them.
  const predeploy = JSON.parse(readFileSync(join(dir, "bus.json"), "utf8"));
  predeploy.sessionPrompts.push({ id: 900, project: "projA", kind: "answer", session: "s9", toolId: "toolu_predeploy",
    picks: [0, 2], other: "", text: "picks 0, 2", by: "phone", ts: Date.now(), status: "queued" });
  writeFileSync(join(dir, "bus.json"), JSON.stringify(predeploy));
  hub = await startTestHub({ dir, ticks: true, env });
  base = hub.base;
  r = await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 0, turns: [] });
  ok("after restart the have answer is 0", r.status === 200 && r.json.have === 0, JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", "/session/chat?project=projA");
  ok("after restart the mirror is empty", r.status === 200 && r.json.turns.length === 0, JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${probeId}`);
  ok("queued prompt survives the restart", r.status === 200 && r.json.status === "queued", JSON.stringify(r.json));

  // ---- #12920: a pre-deploy row (picks/other, no answers) reads as a one-entry answer --------
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
  const predeployRow = (r.json.prompts || []).find(p => p.id === 900);
  ok("a pre-deploy row derives answers from its picks/other",
    JSON.stringify(predeployRow?.answers) === JSON.stringify([{ picks: [0, 2] }]), JSON.stringify(predeployRow));
  ok("a pre-deploy row keeps legacy picks, other absent when blank",
    JSON.stringify(predeployRow?.picks) === "[0,2]" && !("other" in (predeployRow || {})), JSON.stringify(predeployRow));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: 900, host: "mac" });
  ok("claim of a pre-deploy row carries the derived answers",
    r.status === 200 && JSON.stringify(r.json.prompt?.answers) === JSON.stringify([{ picks: [0, 2] }])
    && JSON.stringify(r.json.prompt?.picks) === "[0,2]" && !("other" in (r.json.prompt || {})), JSON.stringify(r.json.prompt));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: 900, outcome: "delivered" });
  ok("pre-deploy row acks delivered", r.status === 200 && r.json.status === "delivered", JSON.stringify(r.json));

  // ---- scope: projA keys never touch projB ----------------------------------
  r = await sFetch(base, reader, "GET", "/session/chat?project=projB");
  ok("projA reader cannot read projB chat", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/session/chat", { project: "projB", session: "x", total: 1, turns: [turn(0, "hi")] });
  ok("projA approver cannot publish projB chat", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projB", text: "cross-project prompt" });
  ok("projA approver cannot prompt projB", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, phone, "GET", `/session/prompts?project=projA`);
  ok("phone approver cannot list the pickup queue (owner-only)", r.status === 403, `status ${r.status}`);

  // ---- prompt lifecycle: claim race, ack outcomes ----------------------------
  r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "ship it", _op: "op-ship-it" });
  const shipId = r.json.id;
  ok("second prompt queued", r.status === 200 && shipId > probeId, JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
  ok("owner pickup lists both queued prompts with text", r.status === 200 && r.json.prompts.length === 2 && r.json.prompts.every(p => p.text), JSON.stringify(r.json.prompts?.map(p => p.id)));
  const c1 = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: shipId, host: "mac" });
  ok("first claim wins and gets the full text", c1.status === 200 && c1.json.prompt?.text === "ship it", JSON.stringify(c1.json));
  r = await sFetch(base, phone, "POST", "/session/prompt/cancel", { id: shipId });
  ok("a claimed prompt cannot be cancelled", r.status === 409 && r.json.status === "claimed", JSON.stringify(r.json));
  const c2 = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: shipId, host: "mac" });
  ok("second claim gets 409", c2.status === 409, `status ${c2.status}`);
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: shipId, outcome: "delivered" });
  ok("ack delivered lands", r.status === 200 && r.json.status === "delivered", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${shipId}`);
  ok("phone reads status delivered", r.json.status === "delivered", JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: shipId, outcome: "delivered" });
  ok("re-acking a terminal prompt is 409", r.status === 409, `status ${r.status}`);
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: probeId, host: "mac" });
  ok("probe prompt claims", r.status === 200, `status ${r.status}`);
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: probeId, outcome: "bogus" });
  ok("unknown outcome is 400", r.status === 400, `status ${r.status}`);
  await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 0, turns: [], meta: { blocked: true },
    prompt: { id: "permission-probe", kind: "permission", title: "Permission needed", text: "Approve the command", options: [], answerable: true, since: Date.now() } });
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: probeId, outcome: "blocked", error: "pane busy" });
  ok("ack blocked holds a plain prompt", r.status === 200 && r.json.status === "held", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${probeId}`);
  ok("old phones read held as queued with heldReason and no failure fields",
    r.json.status === "queued" && r.json.held === true && r.json.heldReason === "Permission needed"
    && r.json.outcome === "" && r.json.error === "", JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", "/events?project=projA&type=chat.prompt.held&limit=2000");
  ok("a held ack is audited as chat.prompt.held with its reason",
    (r.json.events || []).some(e => e.promptId === probeId && e.heldReason === "Permission needed"), JSON.stringify(r.json.events));
  r = await sFetch(base, owner, "GET", "/events?project=projA&type=chat.prompt.failed&limit=2000");
  ok("a held ack is not audited as a failure", !(r.json.events || []).some(e => e.promptId === probeId && e.outcome === "blocked"), JSON.stringify(r.json.events));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: probeId, host: "mac" });
  ok("a held prompt cannot be claimed before release", r.status === 409 && r.json.status === "held", JSON.stringify(r.json));
  r = await sFetch(base, phone, "POST", "/session/prompt/claim", { id: probeId, host: "phone" });
  ok("phone approver cannot claim (owner-only)", r.status === 403, `status ${r.status}`);

  // ---- #13913: outcome "sent" — typed but not yet picked up, terminal and never re-claimed ----
  r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "busy session words" });
  const sentId = r.json.id;
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: sentId, host: "mac" });
  ok("busy-session prompt claims", r.status === 200, `status ${r.status}`);
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: sentId, outcome: "sent", error: "Sent, not yet picked up — the session is mid-turn" });
  ok("ack sent lands as status sent, not failed", r.status === 200 && r.json.status === "sent", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${sentId}`);
  ok("phone reads sent with the explanation", r.json.status === "sent" && r.json.outcome === "sent"
    && /not yet picked up/.test(r.json.error), JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
  ok("a sent prompt is not queued — no seat will ever re-type it",
    !(r.json.prompts || []).some(p => p.id === sentId), JSON.stringify(r.json.prompts?.map(p => p.id)));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: sentId, host: "mac" });
  ok("claiming a sent prompt is 409 — delivery is herdr's answer, never retried", r.status === 409, `status ${r.status}`);

  // ---- #12161 review: POST /session/prompt authorizes the project the write LANDS in --------
  // shipId names an existing projA row; borrowing it must not let a projA key queue into projB.
  r = await sFetch(base, phone, "POST", "/session/prompt", { id: shipId, project: "projB", text: "smuggled into projB" });
  ok("an A-scoped key cannot borrow an A row id to write projB", r.status === 403, `status ${r.status} ${JSON.stringify(r.json)}`);
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projB");
  ok("the smuggled prompt never landed in projB", !(r.json.prompts || []).some(p => p.text === "smuggled into projB"), JSON.stringify(r.json.prompts));

  // ---- cancellation is row-scoped and limited to queued or held work ------------------------
  r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "cancel queued" });
  const cancelledId = r.json.id;
  r = await sFetch(base, phone, "POST", "/session/prompt/cancel", { id: cancelledId });
  ok("a phone cancels its project's queued prompt", r.status === 200 && r.json.status === "cancelled", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${cancelledId}`);
  ok("a cancelled prompt reads as cancelled", r.json.status === "cancelled" && r.json.outcome === "cancelled", JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: cancelledId, host: "mac" });
  ok("a cancelled prompt is never claimable", r.status === 409, JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/prompt", { project: "projB", text: "foreign cancel target" });
  const foreignCancelId = r.json.id;
  r = await sFetch(base, phone, "POST", "/session/prompt/cancel", { id: foreignCancelId, project: "projA" });
  ok("a scoped key cannot cancel another project's prompt by id", r.status === 403, JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", `/session/prompt?id=${foreignCancelId}`);
  ok("the refused cross-project cancel leaves the row queued", r.json.status === "queued", JSON.stringify(r.json));

  // ---- #15328: one batched status read for every pending row, project-scoped ---------------
  r = await sFetch(base, phone, "GET", `/session/prompts/status?project=projA&ids=${cancelledId},${sentId},${probeId},${foreignCancelId},999999,x`);
  const batch = new Map((r.json.prompts || []).map(p => [p.id, p]));
  ok("batch status reads every listed projA row in one request", r.status === 200
    && batch.get(cancelledId)?.status === "cancelled" && batch.get(sentId)?.outcome === "sent" && batch.has(probeId), JSON.stringify(r.json));
  const single = await sFetch(base, phone, "GET", `/session/prompt?id=${probeId}`);
  ok("a batched row matches the single read, held view included", JSON.stringify(batch.get(probeId)) === JSON.stringify(single.json),
    `${JSON.stringify(batch.get(probeId))} vs ${JSON.stringify(single.json)}`);
  ok("batch leaves out another project's row and unknown ids", !batch.has(foreignCancelId) && !batch.has(999999) && batch.size === 3, JSON.stringify([...batch.keys()]));
  r = await sFetch(base, phone, "GET", `/session/prompts/status?project=projB&ids=${foreignCancelId}`);
  ok("a projA key cannot batch-read projB", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, phone, "GET", `/session/prompts/status?ids=${probeId}`);
  ok("batch status without a project is refused", r.status === 400 || r.status === 403, `status ${r.status}`);

  // ---- /session/answer: the phone's pick joins the same queue as kind answer (#12137) ------
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_ask1", picks: [1, 2], _op: "op-answer-1" });
  ok("answer queued by phone approver", r.status === 200 && r.json.status === "queued" && r.json.id > 0, JSON.stringify(r.json));
  const answerId = r.json.id;
  const dupAnswer = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_ask1", picks: [1, 2], _op: "op-answer-1" });
  ok("_op replay returns the same answer id", dupAnswer.json.id === answerId, JSON.stringify(dupAnswer.json));
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", picks: [1] });
  ok("answer without toolId is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_empty" });
  ok("answer with neither picks nor other is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_many", picks: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] });
  ok("picks are capped at 10", r.status === 200, `status ${r.status}`);
  const manyId = r.json.id;
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projB", session: "s9", toolId: "toolu_cross", picks: [0] });
  ok("projA approver cannot answer projB", r.status === 403, `status ${r.status}`);
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
  const answerRow = (r.json.prompts || []).find(p => p.id === answerId);
  ok("pickup lists the answer with kind, session, toolId and picks",
    answerRow?.kind === "answer" && answerRow.session === "s9" && answerRow.toolId === "toolu_ask1"
    && JSON.stringify(answerRow.picks) === "[1,2]", JSON.stringify(answerRow));
  ok("plain prompts list as kind prompt", (r.json.prompts || []).filter(p => p.id !== answerId && p.id !== manyId).every(p => p.kind === "prompt"),
    JSON.stringify((r.json.prompts || []).map(p => [p.id, p.kind])));
  const manyRow = (r.json.prompts || []).find(p => p.id === manyId);
  ok("capped picks visible in the queue view", manyRow?.picks?.length === 10, JSON.stringify(manyRow?.picks));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: answerId, host: "mac" });
  ok("claim carries the full answer payload",
    r.status === 200 && r.json.prompt?.kind === "answer" && r.json.prompt.toolId === "toolu_ask1"
    && JSON.stringify(r.json.prompt.picks) === "[1,2]" && r.json.prompt.session === "s9", JSON.stringify(r.json.prompt));
  // live drill regression: a picks-only answer must not carry other:"" (the relay read it as typed text)
  ok("a picks-only answer carries no other field", !("other" in (r.json.prompt || {})), JSON.stringify(r.json.prompt));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: answerId, outcome: "stale", error: "That question was already answered or replaced." });
  ok("ack stale lands as failed with the error kept", r.status === 200 && r.json.status === "failed", JSON.stringify(r.json));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${answerId}`);
  ok("phone reads the stale outcome", r.json.status === "failed" && r.json.outcome === "stale" && r.json.error.includes("already answered"), JSON.stringify(r.json));
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_other", other: "do it differently", _op: "op-answer-other" });
  ok("other-only answer queues with the text as summary", r.status === 200 && r.json.id > 0, JSON.stringify(r.json));
  const otherId = r.json.id;
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: otherId, host: "mac" });
  ok("claim of an other-answer carries the text", r.json.prompt?.other === "do it differently" && r.json.prompt.text === "do it differently", JSON.stringify(r.json.prompt));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: otherId, outcome: "delivered" });
  ok("other-answer acks delivered", r.status === 200 && r.json.status === "delivered", JSON.stringify(r.json));
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "permission-1", choice: "allow" });
  const choiceId = r.json.id;
  ok("a generic prompt option queues as an answer", r.status === 200 && r.json.status === "queued", JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
  const choiceRow = (r.json.prompts || []).find(p => p.id === choiceId);
  ok("the queue view passes choice to the relay", choiceRow?.kind === "answer" && choiceRow.choice === "allow"
    && !("answers" in choiceRow) && !("picks" in choiceRow) && !("other" in choiceRow), JSON.stringify(choiceRow));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: choiceId, host: "mac" });
  ok("the claimer receives choice, session and toolId", r.status === 200 && r.json.prompt?.choice === "allow"
    && r.json.prompt.session === "s9" && r.json.prompt.toolId === "permission-1", JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: choiceId, outcome: "delivered" });
  ok("a choice answer acks delivered", r.status === 200 && r.json.status === "delivered", JSON.stringify(r.json));
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "permission-blank", choice: "   " });
  ok("a blank choice without picks or other is 400", r.status === 400, JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", "/events?project=projA&type=chat.prompt.queued&limit=2000");
  const answerEv = (r.json.events || []).find(e => e.promptId === answerId);
  ok("answer queueing is audited with kind and toolId", answerEv?.kind === "answer" && answerEv.toolId === "toolu_ask1", JSON.stringify(answerEv));

  // ---- /session/answer: answers[] for a multi-question ask (#12912) -------------------------
  const multiAnswers = [{ picks: [1] }, { picks: [0, 2], other: "Kiwi" }, { picks: [], other: "Oslo" }];
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_multi", answers: multiAnswers });
  ok("a 3-entry answers[] queues", r.status === 200 && r.json.status === "queued", JSON.stringify(r.json));
  const multiId = r.json.id;
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
  const multiRow = (r.json.prompts || []).find(p => p.id === multiId);
  ok("the queue view carries the normalized answers",
    JSON.stringify(multiRow?.answers) === JSON.stringify(multiAnswers), JSON.stringify(multiRow));
  ok("a multi-entry answer has no legacy picks/other on the view",
    multiRow && !("picks" in multiRow) && !("other" in multiRow), JSON.stringify(multiRow));
  // the first answer was acked stale above, so it no longer lists under status=queued
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA");
  const legacyRow = (r.json.prompts || []).find(p => p.id === answerId);
  ok("a legacy {picks} row is normalized to answers too",
    JSON.stringify(legacyRow?.answers) === JSON.stringify([{ picks: [1, 2] }]), JSON.stringify(legacyRow));
  ok("a one-entry answer keeps the legacy picks field, other absent when blank",
    JSON.stringify(legacyRow?.picks) === "[1,2]" && !("other" in legacyRow), JSON.stringify(legacyRow));
  ok("the summary text covers every entry", multiRow?.text === "picks 1; Kiwi; Oslo", JSON.stringify(multiRow?.text));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: multiId, host: "mac" });
  ok("claim carries the full answers payload",
    r.status === 200 && JSON.stringify(r.json.prompt?.answers) === JSON.stringify(multiAnswers), JSON.stringify(r.json.prompt));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: multiId, outcome: "delivered" });
  ok("multi-answer acks delivered", r.status === 200 && r.json.status === "delivered", JSON.stringify(r.json));
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_five",
    answers: [{ picks: [0] }, { picks: [0] }, { picks: [0] }, { picks: [0] }, { picks: [0] }] });
  ok("a 5-entry answers[] is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_blank",
    answers: [{ picks: [0] }, { picks: [], other: "   " }] });
  ok("an entry with neither picks nor a non-blank other is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_zero", answers: [] });
  ok("an empty answers[] is 400", r.status === 400, `status ${r.status}`);
  r = await sFetch(base, phone, "POST", "/session/answer", { project: "projA", session: "s9", toolId: "toolu_ints",
    answers: [{ picks: [1, "x", 2.5, 3] }] });
  ok("non-integer picks are filtered out", r.status === 200, `status ${r.status}`);
  const intsId = r.json.id;
  r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
  const intsRow = (r.json.prompts || []).find(p => p.id === intsId);
  ok("the stored entry keeps only the ints", JSON.stringify(intsRow?.answers) === JSON.stringify([{ picks: [1, 3] }]), JSON.stringify(intsRow));

  // ---- streams: frames reach only scoped readers -----------------------------
  const ownerStream = await openStream(base, owner, "owner");
  const readerStream = await openStream(base, reader, "readerA");
  ok("streams open", ownerStream.status === 200 && readerStream.status === 200);
  // Keep projA blocked until the release step below: an unblocked post releases held rows past their 1s backoff.
  await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s9", total: 1, turns: [turn(0, "stream probe A")], meta: { blocked: true } });
  await sFetch(base, owner, "POST", "/session/chat", { project: "projB", session: "s9", total: 1, turns: [turn(0, "stream probe B")], meta: { blocked: true } });
  const streamPrompt = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "stream prompt", _op: "op-stream-prompt" });
  // Frames arrive in order: a projB frame would be there before this last one.
  await eventually(() => [ownerStream, readerStream].every(s => s.buf.includes('"chat.prompt"')), "the last frame on both streams");
  ok("owner stream sees chat.updated for both projects",
    ownerStream.buf.includes('"chat.updated"') && ownerStream.buf.includes('"projA"') && ownerStream.buf.includes('"projB"'));
  ok("owner stream sees chat.prompt", ownerStream.buf.includes('"chat.prompt"'));
  ok("reader stream sees the projA chat.updated", readerStream.buf.includes('"chat.updated"') && readerStream.buf.includes('"projA"'));
  ok("reader stream never sees projB frames", !readerStream.buf.includes("projB"));
  ok("reader stream sees the projA chat.prompt", readerStream.buf.includes('"chat.prompt"'));
  ownerStream.close(); readerStream.close();

  // ---- the event log carries audit events, never chat.updated -----------------
  r = await sFetch(base, owner, "GET", "/events?project=projA&limit=2000");
  const types = (r.json.events || []).map(e => e.type);
  ok("event log carries chat.prompt.queued/delivered/failed",
    types.includes("chat.prompt.queued") && types.includes("chat.prompt.delivered") && types.includes("chat.prompt.failed"), types.join(","));
  ok("event log never carries chat.updated", !types.includes("chat.updated"));
  const queuedEv = (r.json.events || []).find(e => e.type === "chat.prompt.queued" && e.promptId === shipId);
  ok("queued event truncates text and names the phone", queuedEv && queuedEv.by === "phone" && String(queuedEv.text || "").length <= 500, JSON.stringify(queuedEv));
  ok("cancellation is audited as chat.prompt.failed with outcome cancelled",
    (r.json.events || []).some(e => e.type === "chat.prompt.failed" && e.promptId === cancelledId && e.outcome === "cancelled"));

  // ---- offline: an unclaimed message waits for the next relay --------------
  await hub.tick("persist");
  const storedProbe = JSON.parse(readFileSync(join(dir, "bus.json"), "utf8")).sessionPrompts.find(p => p.id === probeId);
  ok("blank public held fields do not erase the stored blocked outcome and error",
    storedProbe?.outcome === "blocked" && storedProbe.error === "pane busy" && storedProbe.heldCount === 0, JSON.stringify(storedProbe));
  await hub.stop();
  hub = await startTestHub({ dir, ticks: true, env: { ...env, RELAY_PROMPT_TTL_MS: "800", RELAY_PROMPT_SWEEP_MS: "300", RELAY_PERSIST_RETRY_BASE_MS: "100" } });
  base = hub.base;
  const phoneStream = await openStream(base, phone, "phone", "&audience=person");
  r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "nobody home", _op: "op-expire" });
  const expId = r.json.id;
  ok("offline message queued", r.status === 200 && expId > 0, JSON.stringify(r.json));
  await hub.tick("promptSweep", { later: 1300 });   // past the 800ms TTL
  await hub.tick("persist");
  const hasHeldFrame = () => phoneStream.buf.split("\n").some(line => line.includes('"chat.prompt.held"') && line.includes(`"promptId":${expId},`));
  await eventually(hasHeldFrame, "the held frame for the expired prompt");
  phoneStream.close();
  ok("the phone stream gets the held signal before any receipt poll",
    phoneStream.buf.split("\n").some(line => line.includes('"chat.prompt.held"') && line.includes(`"promptId":${expId},`)));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${expId}`);
  ok("unclaimed message becomes held with the offline reason",
    r.json.status === "queued" && r.json.held && /offline/.test(r.json.heldReason) && !r.json.error, JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", "/events?project=projA&type=chat.prompt.held&limit=2000");
  ok("one held event tells the phone to refresh the receipt",
    r.json.events.filter(e => e.promptId === expId && /offline/.test(e.heldReason)).length === 1);
  await hub.stop();
  hub = await startTestHub({ dir, ticks: true, env });
  base = hub.base;
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${expId}`);
  ok("the offline message is still held after restart", r.json.held && /offline/.test(r.json.heldReason));
  r = await sFetch(base, phone, "GET", `/session/prompt?id=${probeId}`);
  ok("a held prompt is exempt from the 120s queued expiry", r.json.status === "queued" && r.json.held === true, JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 0, turns: [], prompt: null, meta: { blocked: false } });
  ok("the first unblocked mirror post after a hub restart is accepted", r.status === 200, JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: expId, host: "second-mac" });
  ok("the newer message waits behind the earlier stream prompt", r.status === 409 && r.json.status === "held", JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: streamPrompt.json.id, host: "mac" });
  ok("the older offline message releases first", r.json.prompt?.text === "stream prompt", JSON.stringify(r.json));
  await sFetch(base, owner, "POST", "/session/prompt/ack", { id: streamPrompt.json.id, host: "mac", outcome: "delivered" });
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: expId, host: "mac" });
  ok("the returning Mac claims the offline text for its first session", r.json.prompt?.session === "s2" && r.json.prompt.text === "nobody home");
  r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: expId, host: "second-mac" });
  ok("another Mac cannot claim the same offline message", r.status === 409);
  await sFetch(base, owner, "POST", "/session/prompt/ack", { id: expId, host: "mac", outcome: "delivered" });
  // A held row rests for a second first, and a fast machine gets here before that is over (#18632).
  // Only a post from the Mac releases it, so keep posting: the one above can come too early.
  const claimProbe = async () => {
    await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 0, turns: [], prompt: null, meta: { blocked: false } });
    return (r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: probeId, host: "mac" })).status !== 409;
  };
  await eventually(claimProbe, "the held row's rest to pass");
  ok("a persisted held row is claimable after the first post-restart unblocked mirror", r.status === 200, JSON.stringify(r.json));
  r = await sFetch(base, owner, "POST", "/session/prompt/ack", { id: probeId, host: "mac", outcome: "delivered" });
  ok("the restart-released prompt acks delivered", r.status === 200 && r.json.status === "delivered", JSON.stringify(r.json));
  r = await sFetch(base, owner, "GET", "/events?project=projA&type=chat.prompt.queued&limit=2000");
  ok("a release is not audited a second time as queued", !(r.json.events || []).some(e => e.promptId === probeId && e.released === true), JSON.stringify(r.json.events));
  r = await sFetch(base, owner, "GET", "/events?project=projA&type=chat.prompt.failed&limit=2000");
  ok("the offline hold emits no failure", !(r.json.events || []).some(e => e.promptId === expId), JSON.stringify(r.json.events?.map(e => e.promptId)));
} finally {
  await hub.stop();
}

// ---- photo attachments ride the prompt queue (#12161) ------------------------
console.log("# photo attachments on the prompt queue");
{
  const attachDir = mkdtempSync(join(tmpdir(), "trantor-12161-"));
  mkdirSync(join(attachDir, ".agent-bus"), { recursive: true });
  let hub = await startTestHub({ dir: attachDir, ticks: true, env });
  const attachmentsPath = join(attachDir, "attachments");
  try {
    let base = hub.base;
    const owner = generate();
    const phone = generate();
    const otherPhone = generate();
    await sFetch(base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
    const inv = await sFetch(base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "approver" }], ttlSec: 60, kind: "human" });
    await sFetch(base, phone, "POST", "/enroll", { token: inv.json.token || "", name: "phone", kind: "human" });
    const otherInv = await sFetch(base, owner, "POST", "/invite", { scopes: [{ project: "projB", role: "approver" }], ttlSec: 60, kind: "human" });
    await sFetch(base, otherPhone, "POST", "/enroll", { token: otherInv.json.token || "", name: "other-phone", kind: "human" });

    const jpeg = Buffer.alloc(2048);
    jpeg[0] = 0xff; jpeg[1] = 0xd8; jpeg[2] = 0xff;   // SOI + marker: the hub checks the JPEG magic
    const b64 = jpeg.toString("base64");

    let r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "what is in this screenshot?", attachments: [{ name: "screenshot.jpg", data: b64 }] });
    ok("phone queues a prompt with a JPEG attachment", r.status === 200 && r.json.status === "queued", JSON.stringify(r.json));
    const photoId = r.json.id;
    let files = [];
    try { files = readdirSync(attachmentsPath); } catch {}
    ok("the bytes are stored on disk next to the state", files.length === 1 && files[0] === `${photoId}-0.jpg`, JSON.stringify(files));

    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "no magic", attachments: [{ name: "x.jpg", data: Buffer.alloc(1024, 7).toString("base64") }] });
    ok("a non-JPEG payload is refused", r.status === 400 && /JPEG/.test(r.json.error), JSON.stringify(r.json));
    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "too big", attachments: [{ name: "x.jpg", data: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(2 * 1024 * 1024)]).toString("base64") }] });
    ok("an attachment over 2 MB is refused", r.status === 400 && /2 MB/.test(r.json.error), JSON.stringify(r.json));
    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "garbage", attachments: [{ name: "x.jpg", data: "!!!not base64!!!" }] });
    ok("non-base64 data is refused", r.status === 400, JSON.stringify(r.json));
    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "five", attachments: Array.from({ length: 5 }, () => ({ name: "x.jpg", data: b64 })) });
    ok("more than four attachments are refused", r.status === 400 && /at most 4/.test(r.json.error), JSON.stringify(r.json));

    r = await sFetch(base, owner, "GET", "/session/prompts?project=projA&status=queued");
    const row = (r.json.prompts || []).find(p => p.id === photoId);
    ok("the pickup listing carries attachment metadata only",
      row && Array.isArray(row.attachments) && row.attachments.length === 1
      && row.attachments[0].name === "screenshot.jpg" && row.attachments[0].size === jpeg.length
      && !row.attachments[0].data && !row.attachments[0].file, JSON.stringify(row?.attachments));

    r = await sFetch(base, owner, "POST", "/session/prompt/ack", { id: photoId, host: "mac", outcome: "delivered" });
    ok("an unclaimed photo cannot be acked", r.status === 409, JSON.stringify(r.json));
    ok("an unclaimed photo survives the refused ack", readFileSync(join(attachmentsPath, `${photoId}-0.jpg`)).equals(jpeg));
    r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: photoId, host: "mac" });
    ok("the claim hands the claiming desktop the attachment metadata",
      r.status === 200 && r.json.prompt?.attachments?.[0]?.name === "screenshot.jpg", JSON.stringify(r.json.prompt?.attachments));
    for (const host of [undefined, "another-mac"]) {
      r = await sFetch(base, owner, "POST", "/session/prompt/ack", { id: photoId, host, outcome: "delivered" });
      ok(`a photo ack from ${host || "no host"} is refused`, r.status === 409, JSON.stringify(r.json));
      ok("the refused ack leaves the claimed photo bytes intact", readFileSync(join(attachmentsPath, `${photoId}-0.jpg`)).equals(jpeg));
      const status = await sFetch(base, phone, "GET", `/session/prompt?id=${photoId}`);
      ok("the refused ack leaves the claim live", status.json.status === "claimed");
    }
    const dl = await fetch(`${base}/session/attachment?id=${photoId}&n=0`, { headers: signRequest({ pubkey: owner.pubkey, privkey: owner.privkey }, { method: "GET", path: `/session/attachment?id=${photoId}&n=0` }) });
    const bytes = Buffer.from(await dl.arrayBuffer());
    ok("the claimed attachment downloads byte-for-byte as JPEG",
      dl.status === 200 && dl.headers.get("content-type") === "image/jpeg" && bytes.equals(jpeg), `status ${dl.status} len ${bytes.length}`);
    const missing = await sFetch(base, owner, "GET", `/session/attachment?id=${photoId}&n=1`);
    ok("an out-of-range attachment index is 404", missing.status === 404, `status ${missing.status}`);
    const forbidden = await sFetch(base, phone, "GET", `/session/attachment?id=${photoId}&n=0`);
    ok("the phone cannot read attachments back (owner-only)", forbidden.status === 403, `status ${forbidden.status}`);

    r = await sFetch(base, owner, "POST", "/session/prompt/ack", { host: "mac", id: photoId, outcome: "delivered" });
    ok("delivery acked", r.status === 200 && r.json.status === "delivered", JSON.stringify(r.json));
    try { files = readdirSync(attachmentsPath); } catch { files = []; }
    ok("a terminal prompt's bytes are removed", files.length === 0, JSON.stringify(files));

    // Card drill: blocked keeps the photo, unblocking releases the row, and cancel is terminal.
    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "held photo drill",
      attachments: [{ name: "held.jpg", data: b64 }] });
    const heldPhotoId = r.json.id;
    const blockedPrompt = { id: "photo-permission", kind: "permission", title: "Allow the photo command?", text: "Command approval",
      options: [{ id: "allow", label: "Allow once" }], answerable: true, since: Date.now() };
    await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 0, turns: [], prompt: blockedPrompt, meta: { blocked: true } });
    r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: heldPhotoId, host: "mac" });
    ok("the drill photo prompt claims before the blocked ack", r.status === 200, JSON.stringify(r.json));
    r = await sFetch(base, owner, "POST", "/session/prompt/ack", { id: heldPhotoId, host: "mac", outcome: "blocked" });
    ok("the drill blocked ack holds the row", r.status === 200 && r.json.status === "held", JSON.stringify(r.json));
    r = await sFetch(base, phone, "GET", `/session/prompt?id=${heldPhotoId}`);
    ok("the drill GET is queued with held:true and the prompt title",
      r.json.status === "queued" && r.json.held === true && r.json.heldReason === blockedPrompt.title, JSON.stringify(r.json));
    r = await sFetch(base, otherPhone, "POST", "/session/prompt/cancel", { id: heldPhotoId });
    ok("a project-B key gets 403 cancelling project A's held row", r.status === 403, JSON.stringify(r.json));
    r = await sFetch(base, phone, "GET", `/session/prompt?id=${heldPhotoId}`);
    ok("the foreign-key refusal leaves project A's row held", r.json.status === "queued" && r.json.held === true, JSON.stringify(r.json));
    let download = await fetch(`${base}/session/attachment?id=${heldPhotoId}&n=0`, {
      headers: signRequest({ pubkey: owner.pubkey, privkey: owner.privkey }, { method: "GET", path: `/session/attachment?id=${heldPhotoId}&n=0` }),
    });
    ok("the held photo remains fetchable", download.status === 200 && Buffer.from(await download.arrayBuffer()).equals(jpeg), `status ${download.status}`);
    r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: heldPhotoId, host: "mac" });
    ok("the held drill row is not claimable", r.status === 409, JSON.stringify(r.json));
    await hub.later(1100);
    await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 0, turns: [], prompt: null, meta: { blocked: false } });
    r = await sFetch(base, phone, "GET", `/session/prompt?id=${heldPhotoId}`);
    ok("an eligible unblocked post requeues the held drill row", r.json.status === "queued" && !("held" in r.json), JSON.stringify(r.json));
    r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: heldPhotoId, host: "mac" });
    ok("the released drill row is claimable with its photo", r.status === 200 && r.json.prompt?.attachments?.[0]?.name === "held.jpg", JSON.stringify(r.json));
    await sFetch(base, owner, "POST", "/session/prompt/ack", { id: heldPhotoId, host: "mac", outcome: "delivered" });

    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "cancel held photo drill",
      attachments: [{ name: "cancelled.jpg", data: b64 }] });
    const cancelHeldId = r.json.id;
    await sFetch(base, owner, "POST", "/session/chat", { project: "projA", session: "s2", total: 0, turns: [], prompt: blockedPrompt, meta: { blocked: true } });
    await sFetch(base, owner, "POST", "/session/prompt/claim", { id: cancelHeldId, host: "mac" });
    await sFetch(base, owner, "POST", "/session/prompt/ack", { id: cancelHeldId, host: "mac", outcome: "blocked" });
    r = await sFetch(base, phone, "POST", "/session/prompt/cancel", { id: cancelHeldId });
    ok("the phone cancels a held photo prompt", r.status === 200 && r.json.status === "cancelled", JSON.stringify(r.json));
    r = await sFetch(base, phone, "GET", `/session/prompt?id=${cancelHeldId}`);
    ok("the cancelled held row reads as cancelled", r.json.status === "cancelled" && r.json.outcome === "cancelled", JSON.stringify(r.json));
    r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: cancelHeldId, host: "mac" });
    ok("the cancelled held row is never claimable", r.status === 409, JSON.stringify(r.json));
    download = await fetch(`${base}/session/attachment?id=${cancelHeldId}&n=0`, {
      headers: signRequest({ pubkey: owner.pubkey, privkey: owner.privkey }, { method: "GET", path: `/session/attachment?id=${cancelHeldId}&n=0` }),
    });
    await download.arrayBuffer();
    ok("cancelling a held row removes its photo", download.status === 404, `status ${download.status}`);

    // Exactly 64 MiB is allowed across live rows; completion releases the budget.
    const maxJPEG = Buffer.alloc(2 * 1024 * 1024);
    maxJPEG.set([0xff, 0xd8, 0xff]);
    const fourPhotos = Array.from({ length: 4 }, () => ({ name: "full.jpg", data: maxJPEG.toString("base64") }));
    const quotaIds = [];
    for (let batch = 0; batch < 8; batch++) {
      r = await sFetch(base, owner, "POST", "/session/prompt", { project: "quota", text: "photos", attachments: fourPhotos });
      ok(`quota accepts 8 MiB batch ${batch + 1} up to exactly 64 MiB`, r.status === 200, JSON.stringify(r.json));
      quotaIds.push(r.json.id);
      if (batch === 0) await sFetch(base, owner, "POST", "/session/prompt/claim", { id: r.json.id, host: "mac" });
    }
    const filesAtCap = readdirSync(attachmentsPath).sort();
    r = await sFetch(base, owner, "POST", "/session/prompt", { project: "quota", text: "over budget", attachments: [{ name: "small.jpg", data: b64 }] });
    ok("live photos over 64 MiB return 413", r.status === 413 && /64 MiB/.test(r.json.error), JSON.stringify(r.json));
    ok("quota refusal writes no attachment files", JSON.stringify(readdirSync(attachmentsPath).sort()) === JSON.stringify(filesAtCap));
    const quotaRows = await sFetch(base, owner, "GET", "/session/prompts?project=quota");
    ok("quota refusal does not queue a prompt", quotaRows.json.prompts.length === 8);
    r = await sFetch(base, owner, "POST", "/session/prompt", { project: "quota", text: "text needs no image budget" });
    ok("text-only prompts still work at the image quota", r.status === 200);
    r = await sFetch(base, owner, "POST", "/session/prompt", { project: "other-quota", text: "independent budget", attachments: [{ name: "small.jpg", data: b64 }] });
    ok("another project has an independent image quota", r.status === 200);
    await sFetch(base, owner, "POST", "/session/prompt/ack", { id: quotaIds[0], host: "mac", outcome: "delivered" });
    r = await sFetch(base, owner, "POST", "/session/prompt", { project: "quota", text: "freed budget", attachments: fourPhotos });
    ok("a terminal row frees its image budget", r.status === 200, JSON.stringify(r.json));

    // a queued attachment prompt survives a restart; a stray file is swept at boot
    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "restart with photo", attachments: [{ name: "again.jpg", data: b64 }] });
    const survivor = r.json.id;
    writeFileSync(join(attachmentsPath, "999-0.jpg"), Buffer.from("stray"));
    await hub.tick("persist");
    await hub.stop();
    hub = await startTestHub({ dir: attachDir, ticks: true, env });
    base = hub.base;
    try { files = readdirSync(attachmentsPath); } catch { files = []; }
    ok("a stray unreferenced file is swept at boot", !files.includes("999-0.jpg"), JSON.stringify(files));
    ok("the queued prompt's bytes survive the restart", files.includes(`${survivor}-0.jpg`), JSON.stringify(files));
    const redownload = await fetch(`${base}/session/attachment?id=${survivor}&n=0`, { headers: signRequest({ pubkey: owner.pubkey, privkey: owner.privkey }, { method: "GET", path: `/session/attachment?id=${survivor}&n=0` }) });
    ok("the attachment still downloads after the restart", redownload.status === 200, `status ${redownload.status}`);
    r = await sFetch(base, owner, "POST", "/session/prompt/claim", { id: survivor, host: "mac" });
    ok("the attachment prompt claims after the restart", r.status === 200, `status ${r.status}`);

    // #12161 review: a 1.5 MiB JPEG (over the 4 MiB default body cap's neighborhood, well under
    // the 16 MiB prompt cap) must still upload — the cap is per-endpoint, not a flat wall.
    const bigJpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(1536 * 1024)]);
    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "big but real", attachments: [{ name: "big.jpg", data: bigJpeg.toString("base64") }] });
    ok("a 1.5 MiB JPEG rides the prompt body cap", r.status === 200 && r.json.status === "queued", JSON.stringify(r.json));

    // #12161 review: a claim the Mac never finishes must not pin its bytes past the TTL.
    r = await sFetch(base, phone, "POST", "/session/prompt", { project: "projA", text: "claimed then abandoned", attachments: [{ name: "c.jpg", data: b64 }] });
    const abandoned = r.json.id;
    ok("abandoned prompt queued with photo", r.status === 200 && abandoned > 0, JSON.stringify(r.json));
    await sFetch(base, owner, "POST", "/session/prompt/claim", { id: abandoned, host: "mac" });
    await hub.tick("persist");
    await hub.stop();
    const persisted = JSON.parse(readFileSync(join(attachDir, "bus.json"), "utf8"));
    persisted.sessionPrompts.find(p => p.id === abandoned).claimedAt = Date.now() - 301000;
    writeFileSync(join(attachDir, "bus.json"), JSON.stringify(persisted));
    hub = await startTestHub({ dir: attachDir, ticks: true, env: { ...env, RELAY_PROMPT_TTL_MS: "800", RELAY_PROMPT_SWEEP_MS: "300" } });
    base = hub.base;
    await hub.tick("promptSweep");
    r = await sFetch(base, phone, "GET", `/session/prompt?id=${abandoned}`);
    ok("a claimed-but-never-delivered prompt expires", r.json.status === "expired" && /never delivered/.test(r.json.error || ""), JSON.stringify(r.json));
    try { files = readdirSync(attachmentsPath); } catch { files = []; }
    ok("the expired claim's bytes are removed", !files.includes(`${abandoned}-0.jpg`), JSON.stringify(files));
  } finally {
    await hub.stop();
  }
}

// ---- request bodies are capped before authentication (#12161 review) ----------
console.log("# request body caps");
{
  const capDir = mkdtempSync(join(tmpdir(), "trantor-12161-cap-"));
  mkdirSync(join(capDir, ".agent-bus"), { recursive: true });
  let hub = await startTestHub({ dir: capDir, env });
  try {
    const base = hub.base;
    const owner = generate();
    let r = await sFetch(base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
    ok("owner enrolled on the caps hub", r.status < 400, `status ${r.status}`);

    // An UNSIGNED 5 MiB body never reaches auth: the default 4 MiB cap fires while streaming.
    // Before the cap this request was fully buffered and then answered 401.
    r = await rawFetch(base, "POST", "/send", JSON.stringify({ text: "z".repeat(5 * 1024 * 1024) }));
    ok("an unsigned 5 MiB body is 413 at the default cap, before auth", r.status === 413, `status ${r.status} ${JSON.stringify(r.json)}`);

    // /session/prompt alone rides the 16 MiB cap: 5 MiB of text parses (and dies on the
    // text-length rule), proving the cap is per-endpoint rather than a flat wall.
    r = await sFetch(base, owner, "POST", "/session/prompt", { project: "projA", text: "w".repeat(5 * 1024 * 1024) });
    ok("a 5 MiB prompt body parses under the 16 MiB prompt cap", r.status === 400 && /8000/.test(r.json.error || ""), `status ${r.status} ${JSON.stringify(r.json)}`);

    r = await sFetch(base, owner, "POST", "/session/prompt", { project: "projA", text: "y".repeat(17 * 1024 * 1024) });
    ok("a 17 MiB prompt body is 413 even under the prompt cap", r.status === 413, `status ${r.status} ${JSON.stringify(r.json)}`);
    r = await sFetch(base, owner, "GET", "/session/prompts?project=projA");
    ok("no over-cap prompt ever reached the queue", (r.json.prompts || []).length === 0, JSON.stringify(r.json.prompts));
  } finally {
    await hub.stop();
  }
}

// ---- attachments need a configured store ------------------------------------
console.log("# attachment storage guard");
{
  const rt = createSessionRuntime({
    state: { sessionPrompts: [] }, markDirty: () => {},
    appendEvent: () => {}, pushEventToStreams: () => {},
  });
  let out = null;
  await rt.route({
    req: { method: "POST" }, res: {}, q: {}, P: "/session/prompt", auth: { identity: { name: "phone" } },
    ctx: { body: async () => ({ project: "projA", text: "hi", attachments: [{ name: "x.jpg", data: "aGk=" }] }),
      json: (res, code, body) => { out = { code, body }; return true; }, canon: (x) => x },
  });
  ok("a runtime without attachment storage refuses attachments", out?.code === 400, JSON.stringify(out));
  out = null;
  await rt.route({
    req: { method: "POST" }, res: {}, q: {}, P: "/session/prompt", auth: { identity: { name: "phone" } },
    ctx: { body: async () => ({ project: "projA", text: "hi" }),
      json: (res, code, body) => { out = { code, body }; return true; }, canon: (x) => x },
  });
  ok("plain prompts still queue without attachment storage", out?.code === 200, JSON.stringify(out));
}

// ---- ask blocks raise pushes: one ask.opened per toolId, cleared by ask.answered (#12137) ---
console.log("# ask push wiring on the chat mirror");
{
  const pushed = [];
  const logged = [];
  const deliveries = [];
  const activityUpdates = [];
  const state = {
    sessionPrompts: [], peers: {}, identities: { phone: { name: "phone", kind: "human" } },
    requests: [], messages: [], tasks: [], proposals: [], capturePeople: [],
    devices: [{ pubkey: "phone", apns_token: "a".repeat(64) }],
  };
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const notifier = createNotifier({
    state, markDirty() {}, canRead: () => true,
    env: { APNS_KEY_ID: "test", APNS_TEAM_ID: "test",
      APNS_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }) },
    transport: async request => {
      const body = JSON.parse(request.body);
      if (request.headers["apns-push-type"] === "liveactivity") activityUpdates.push(body);
      else deliveries.push(body);
      return { status: 200 };
    },
  });
  let at = 100000;
  const timers = new Map();
  const clock = { now: () => at,
    setTimer(fn, delay) { const handle = { unref() {} }; timers.set(handle, { fn, at: at + delay }); return handle; },
    clearTimer(handle) { timers.delete(handle); } };
  async function advance(ms) {
    const end = at + ms;
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      at = next[1].at; timers.delete(next[0]); next[1].fn(); await new Promise(setImmediate);
    }
    at = end; await new Promise(setImmediate);
  }
  let needsYou;
  const rt = createSessionRuntime({
    state, markDirty: () => {}, now: clock.now,
    appendEvent: (type) => logged.push(type),
    pushEventToStreams: event => needsYou?.changed(event),
    notifier: { ...notifier, notify: async event => { pushed.push(event); await notifier.notify(event); } },
  });
  const context = { state, now: clock.now, canRead: () => true, scopeAllows: () => true,
    overseer: { listHolds: () => [] }, listNeedsYouChat: rt.listNeedsYouChat, pushEventToStreams() {} };
  needsYou = createNeedsYouRuntime(context, clock);
  const live = createLiveActivities({ state, markDirty() {}, canRead: () => true, ...clock,
    notifier, needsYou: (identity, muted) => needsYou.activitySummary(identity, muted) });
  context.notifyNeedsYou = () => live.refresh();
  notifier.observeActivities(live.notify);
  needsYou.refresh();
  await live.register(state.devices[0], "ask-activity", "b".repeat(64));
  try {
  // mergeChat is route-internal; drive it through route() the way the hub does.
  async function merge(b) {
    let out = null;
    await rt.route({
      req: { method: "POST" }, res: {}, q: {}, P: "/session/chat", auth: { identity: { name: "mac" } },
      ctx: { body: async () => b, json: (res, code, body) => { out = { code, body }; return true; }, canon: (x) => x },
    });
    return out;
  }
  const askTurn = (answer) => {
    const block = { kind: "tool", tool: "AskUserQuestion", tool_id: "toolu_1", ask: [{ question: "Ship it?" }] };
    if (answer) block.answer = answer;
    return { idx: 0, role: "assistant", blocks: [block] };
  };
  const publish = (turns, session = "s1") => merge({ project: "askproj", session, total: turns.length, turns, host: "mac" });
  const r0 = await publish([askTurn(null)]);
  ok("publish with an unanswered ask returns ok", r0?.code === 200, JSON.stringify(r0));
  await advance(10000);
  ok("one internal ask.opened event retains the first question text",
    pushed.length === 1 && pushed[0].type === "ask.opened" && pushed[0].toolId === "toolu_1"
    && pushed[0].project === "askproj" && pushed[0].question === "Ship it?" && pushed[0].by === "mac", JSON.stringify(pushed));
  ok("one APNs ask alert omits question text", deliveries.length === 1
    && deliveries[0].kind === "ask" && !Object.hasOwn(deliveries[0], "question")
    && !JSON.stringify(deliveries).includes("Ship it?"));
  ok("ask mirror updates the activity", activityUpdates.at(-1).aps["content-state"].state === "needs-you");
  ok("unblocked question agrees across list, badge and activity", needsYou.view(state.identities.phone).counts.needsYou === 1
    && needsYou.badgeCount(state.identities.phone) === 1
    && activityUpdates.at(-1).aps["content-state"].needsYouCount === 1);
  const openUpdates = activityUpdates.length;
  await publish([askTurn(null)]);
  await advance(10000);
  ok("republishing the same open ask does not re-alert", pushed.length === 1, `got ${pushed.length}`);
  ok("republishing sends neither APNs alert nor activity update",
    deliveries.length === 1 && activityUpdates.length === openUpdates);
  await publish([askTurn("Yes, ship it")]);
  await advance(10000);
  ok("the block gaining an answer emits ask.answered once",
    pushed.length === 2 && pushed[1].type === "ask.answered" && pushed[1].toolId === "toolu_1", JSON.stringify(pushed));
  ok("answer sends one silent APNs clear", deliveries.length === 2
    && deliveries[1].aps["content-available"] === 1 && !deliveries[1].aps.alert);
  ok("answered question leaves the list, badge and activity", needsYou.view(state.identities.phone).counts.needsYou === 0
    && needsYou.badgeCount(state.identities.phone) === 0
    && activityUpdates.at(-1).aps["content-state"].needsYouCount === 0);
  const answeredUpdates = activityUpdates.length;
  await publish([askTurn("Yes, ship it")]);
  await advance(10000);
  ok("an answered block never re-alerts or re-clears", pushed.length === 2, `got ${pushed.length}`);
  ok("answered replay sends neither APNs clear nor activity update",
    deliveries.length === 2 && activityUpdates.length === answeredUpdates);
  // the kind:"ask" wire variant alerts too, keyed on toolId
  await publish([{ idx: 1, role: "assistant", blocks: [{ kind: "ask", toolId: "toolu_2", text: "Plain ask?" }] }]);
  await advance(10000);
  ok("a kind:ask block retains text in its internal event",
    pushed.length === 3 && pushed[2].type === "ask.opened" && pushed[2].question === "Plain ask?", JSON.stringify(pushed[2]));
  ok("kind:ask APNs alert omits question text", deliveries.length === 3
    && !Object.hasOwn(deliveries[2], "question") && !JSON.stringify(deliveries).includes("Plain ask?"));
  // a session switch forgets the old asks; the same toolId alerts again under the new session
  await publish([askTurn(null)], "s2");
  await advance(10000);
  ok("a session switch re-arms the dedupe", pushed.length === 4 && pushed[3].type === "ask.opened" && pushed[3].toolId === "toolu_1", `got ${pushed.length}`);
  ok("session switch sends exactly one new APNs alert", deliveries.length === 4);
  await publish([], "s3");
  await advance(10000);
  ok("empty session switch refreshes activity without an ask alert", pushed.length === 4
    && deliveries.length === 4 && activityUpdates.at(-1).aps["content-state"].state === "unavailable");
  ok("ask events never touch the audit log", !logged.some(t => String(t).startsWith("ask.")), logged.join(","));
  } finally { live.close(); needsYou.close(); }
}
// A mirrored generic prompt rides the existing ask alerts, Now rows and notification lookup.
{
  const notifications = [];
  const rt = createSessionRuntime({ state: { sessionPrompts: [] }, markDirty() {}, appendEvent() {}, pushEventToStreams() {},
    notifier: { notify: async event => { notifications.push(event); }, notifyActivities() {} } });
  async function publish(prompt, blocked) {
    let out;
    await rt.route({ req: { method: "POST" }, res: {}, q: {}, P: "/session/chat", auth: { identity: { name: "mac" } },
      ctx: { body: async () => ({ project: "generic", session: "s", total: 0, turns: [], prompt, meta: { blocked } }),
        json: (_res, code, body) => { out = { code, body }; return true; }, canon: x => x } });
    return out;
  }
  const prompt = { id: "elicitation-7", kind: "elicitation", title: "Continue anonymously?", text: "Choose how to continue",
    options: [{ id: "accept", label: "Accept" }, { id: "decline", label: "Decline" }], answerable: true, since: 123456 };
  await publish(prompt, true);
  await new Promise(setImmediate);
  ok("a mirrored prompt emits ask.opened keyed by prompt.id", notifications.length === 1
    && notifications[0].type === "ask.opened" && notifications[0].toolId === prompt.id && notifications[0].question === prompt.title, JSON.stringify(notifications));
  const rows = rt.listNotificationAsks();
  ok("Now and Live Activity list the mirrored prompt as an ask row", rows.length === 1 && rows[0].kind === "ask"
    && rows[0].toolId === prompt.id && rows[0].session === "s" && rows[0].ts === prompt.since, JSON.stringify(rows));
  ok("notification lookup resolves the mirrored prompt's session", rt.findNotificationAsk("generic", prompt.id)?.session === "s");
  await publish(prompt, true);
  await new Promise(setImmediate);
  ok("republishing a mirrored prompt does not re-alert", notifications.length === 1, JSON.stringify(notifications));
  await publish(null, false);
  await new Promise(setImmediate);
  ok("clearing a mirrored prompt emits ask.answered and removes its Now row", notifications.length === 2
    && notifications[1].type === "ask.answered" && notifications[1].toolId === prompt.id
    && rt.listNotificationAsks().length === 0 && rt.findNotificationAsk("generic", prompt.id) === null, JSON.stringify(notifications));
}
// Claim leases must cover both the crew execution window and prompts waiting behind its lock.
{
  const state = { sessionPrompts: [], sessionPromptSeq: 0 };
  const events = [];
  const runtime = createSessionRuntime({ state, markDirty() {}, appendEvent: (...args) => events.push(args), pushEventToStreams() {} });
  async function call(path, body = {}, method = "POST") {
    let out;
    await runtime.route({ req: { method }, res: {}, q: body, P: path, auth: { identity: { name: "mac" } },
      ctx: { body: async () => body, json: (_res, code, value) => { out = { code, value }; return true; }, canon: x => x } });
    return out;
  }
  for (const kind of ["crew", "prompt"]) {
    for (const seconds of [200, 240]) {
      const row = { id: ++state.sessionPromptSeq, project: "projA", kind, text: "live", status: "claimed", host: "mac", claimedAt: Date.now() - seconds * 1000 };
      state.sessionPrompts.push(row);
      const read = await call("/session/prompt", { id: row.id }, "GET");
      ok(`${seconds}s ${kind} claim survives a sweep`, read.value.status === "claimed", JSON.stringify(read));
      const ack = await call("/session/prompt/ack", { host: "mac", id: row.id, outcome: kind === "crew" ? "done" : "delivered" });
      ok(`${seconds}s ${kind} claim acks successfully`, ack.code === 200, JSON.stringify(ack));
    }
  }
  const waiting = { id: ++state.sessionPromptSeq, project: "projA", status: "claimed", host: "mac", claimedAt: Date.now() - 240000 };
  state.sessionPrompts.push(waiting);
  let result = await call("/session/prompt/claim", { id: waiting.id, host: "other", renew: true });
  ok("another host cannot renew a claim", result.code === 409 && !waiting.renewedAt);
  result = await call("/session/prompt/claim", { id: waiting.id, host: "mac", renew: true });
  ok("the claiming host can renew without receiving another delivery payload", result.code === 200 && !result.value.prompt && waiting.renewedAt > 0);
  waiting.claimedAt = Date.now() - 600000;
  result = await call("/session/prompt", { id: waiting.id }, "GET");
  ok("renewals keep lock-waiting work live beyond its original lease", result.value.status === "claimed");
  waiting.renewedAt = Date.now() - 301000;
  result = await call("/session/prompt", { id: waiting.id }, "GET");
  ok("an abandoned renewed claim eventually expires", result.value.status === "expired");
  result = await call("/session/prompt/claim", { id: waiting.id, host: "mac", renew: true });
  ok("renewal cannot resurrect an expired claim", result.code === 409);
  ok("only the abandoned claim emits an expiry event", events.length === 5 && events.filter(e => e[0] === "chat.prompt.failed").length === 1);
}
// Held rows release oldest first on eligible unblocked posts, and expire after 24 hours.
{
  const ts = Date.now();
  const state = { sessionPromptSeq: 4, sessionPrompts: [
    { id: 1, project: "release", text: "oldest", status: "held", heldAt: ts - 3000, ts: ts - 5000 },
    { id: 2, project: "release", text: "newer", status: "held", heldAt: ts - 2000, ts: ts - 4000 },
    { id: 3, project: "other", text: "other", status: "held", heldAt: ts - 1000, ts: ts - 3000 },
    { id: 4, project: "ttl", text: "too old", status: "held", heldAt: ts - 24 * 60 * 60 * 1000 - 1000, ts: ts - 5000 },
  ] };
  const pushed = [];
  const runtime = createSessionRuntime({ state, markDirty() {}, appendEvent() {}, pushEventToStreams: event => pushed.push(event) });
  async function call(path, body = {}, method = "POST") {
    let out;
    await runtime.route({ req: { method }, res: {}, q: body, P: path, auth: { identity: { name: "mac" } },
      ctx: { body: async () => body, json: (_res, code, value) => { out = { code, value }; return true; }, canon: x => x } });
    return out;
  }
  const mirror = blocked => ({ project: "release", session: "s", total: 0, turns: [], meta: { blocked },
    prompt: blocked ? { id: "blocking", title: "Waiting", text: "", options: [], answerable: false, since: ts } : null });
  await call("/session/chat", mirror(true));
  ok("entering blocked does not release held rows", state.sessionPrompts.filter(p => p.project === "release").every(p => p.status === "held")
    && !pushed.some(event => event.type === "chat.prompt"), JSON.stringify(pushed));
  await call("/session/chat", mirror(true));
  ok("a repeated blocked mirror has no release timer or push", !pushed.some(event => event.type === "chat.prompt"), JSON.stringify(pushed));
  await call("/session/chat", mirror(false));
  const released = pushed.filter(event => event.type === "chat.prompt");
  ok("an eligible unblocked post pushes held rows oldest first", JSON.stringify(released.map(event => event.id)) === "[1,2]", JSON.stringify(released));
  ok("only the unblocked project's rows requeue with fresh timestamps", state.sessionPrompts[0].status === "queued"
    && state.sessionPrompts[1].status === "queued" && state.sessionPrompts[0].ts >= ts && state.sessionPrompts[1].ts >= ts
    && state.sessionPrompts[2].status === "held", JSON.stringify(state.sessionPrompts));
  const oldPhone = await call("/session/prompt", { id: 3 }, "GET");
  ok("an unrelated held row still reads queued to old phones", oldPhone.value.status === "queued" && oldPhone.value.held === true, JSON.stringify(oldPhone));
  const expired = await call("/session/prompt", { id: 4 }, "GET");
  ok("a held row has its own 24 hour expiry", expired.value.status === "expired" && expired.value.outcome === "expired"
    && /never delivered.*send.*again/i.test(expired.value.error), JSON.stringify(expired));
}
// A relay that keeps acking blocked is retried with per-row exponential gaps, not on every post.
{
  const state = { sessionPromptSeq: 1, sessionPrompts: [
    { id: 1, project: "retry", text: "retry", status: "claimed", host: "mac", claimedAt: Date.now(), ts: Date.now() },
  ] };
  const events = [];
  const pushed = [];
  const runtime = createSessionRuntime({ state, markDirty() {}, appendEvent: (...args) => events.push(args), pushEventToStreams: event => pushed.push(event) });
  const row = state.sessionPrompts[0];
  async function call(path, body = {}, method = "POST") {
    let out;
    await runtime.route({ req: { method }, res: {}, q: body, P: path, auth: { identity: { name: "mac" } },
      ctx: { body: async () => body, json: (_res, code, value) => { out = { code, value }; return true; }, canon: x => x } });
    return out;
  }
  const unblocked = () => call("/session/chat", { project: "retry", session: "s", total: 0, turns: [], prompt: null, meta: { blocked: false } });
  await unblocked();
  let result = await call("/session/prompt/ack", { id: 1, host: "mac", outcome: "blocked", error: "still blocked" });
  ok("a blocked ack after the mirror is already unblocked is held with heldCount zero", result.code === 200 && row.status === "held" && row.heldCount === 0, JSON.stringify(row));
  await unblocked();
  ok("the one-second first backoff prevents an immediate release loop", row.status === "held" && !pushed.some(event => event.type === "chat.prompt"), JSON.stringify(row));
  row.heldAt = Date.now() - 1100;
  await unblocked();
  ok("the next eligible unblocked post releases the late blocked ack", row.status === "queued" && pushed.filter(event => event.type === "chat.prompt").length === 1, JSON.stringify(row));
  for (const [heldCount, tooYoungMs, eligibleMs] of [[1, 1100, 2100], [2, 2100, 4100]]) {
    await call("/session/prompt/claim", { id: 1, host: "mac" });
    await call("/session/prompt/ack", { id: 1, host: "mac", outcome: "blocked", error: "blocked again" });
    ok(`blocked retry records heldCount ${heldCount}`, row.status === "held" && row.heldCount === heldCount, JSON.stringify(row));
    const releases = pushed.filter(event => event.type === "chat.prompt").length;
    row.heldAt = Date.now() - tooYoungMs;
    await unblocked();
    ok(`heldCount ${heldCount} is not released inside its growing gap`, row.status === "held"
      && pushed.filter(event => event.type === "chat.prompt").length === releases, JSON.stringify(row));
    row.heldAt = Date.now() - eligibleMs;
    await unblocked();
    ok(`heldCount ${heldCount} releases after its growing gap`, row.status === "queued"
      && pushed.filter(event => event.type === "chat.prompt").length === releases + 1, JSON.stringify(row));
  }
  await call("/session/chat", { project: "timed", session: "s", total: 2, turns: [{ idx: 0, role: "user", blocks: [], ts: 1700 }, { idx: 1, role: "user", blocks: [], ts: "soon" }] });
  const timed = (await call("/session/chat", { project: "timed" }, "GET")).value.turns;
  ok("a turn keeps the time it was said, and a time nobody can read is left out", timed[0].ts === 1700 && !("ts" in timed[1]), JSON.stringify(timed));
  ok("retries leave no audit rows: no release event, and one held event for three holds",
    events.filter(event => event[0] === "chat.prompt.queued" && event[3]?.released === true).length === 0
      && events.filter(event => event[0] === "chat.prompt.held").length === 1, JSON.stringify(events));
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
