#!/usr/bin/env node
// #15466: the hub meters + audits each relay call (seat, tool, card, time), not each script, so a
// code-mode seat that fires dozens of calls in one exec still lands one attributed row per call.
// A per-seat burst over the limit is refused with a readable 429, and the destructive gates
// (move-to-done needs a drill line; a proposal needs its bound) hold whatever the caller shape.
import "../isolate-bus.mjs";
import { loadOrCreate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${detail}`); } };

console.log("# trantor relay-meter tests");

const hub = await startTestHub({ env: { RELAY_BURST_LIMIT: "30", RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
try {
  const base = hub.base;
  const PROJ = "relaymeter";
  const operator = loadOrCreate("operator", "human");
  const seatA = loadOrCreate("seatA", "agent");
  const seatB = loadOrCreate("seatB", "agent");
  const request = async (identity, method, path, payload) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const headers = { "content-type": "application/json", ...signRequest(identity, { method, path, body }) };
    const response = await fetch(base + path, { method, headers, body });
    return { status: response.status, json: await response.json() };
  };
  const post = (p, b, identity = operator) => request(identity, "POST", p, b);
  const get = (p) => request(operator, "GET", p).then(r => r.json);
  const postJson = (p, b) => post(p, b, b.session === "seatA" ? seatA : seatB);
  for (const identity of [operator, seatA, seatB]) {
    const enrolled = await post("/enroll", {
      name: identity.name, kind: identity === operator ? "human" : "agent",
      scopes: [{ project: "*", role: "owner" }],
    }, identity);
    ok(`enroll ${identity.name}`, enrolled.status === 200);
  }
  await post("/register", { session: "seatA", project: PROJ, status: "working" });
  const fixture = (await post("/task", { project: PROJ, title: "read fixture", by: operator.name })).json.task;

  // Thirty mixed requests, with no session query: the signing identity supplies attribution.
  const calls = [
    ["POST", "/status", { session: "seatA", project: PROJ, status: "working" }],
    ["GET", `/card?id=${fixture.id}`],
    ["GET", `/tasks?project=${PROJ}`],
    ["GET", `/peers?project=${PROJ}`],
    ["GET", `/contracts?project=${PROJ}&session=seatA`],
    ["POST", "/send", { from: "seatA", to: "seatB", project: PROJ, text: "context", wake: false, card: fixture.id }],
  ];
  const responses = [];
  for (let i = 0; i < 30; i++) responses.push(await request(seatA, ...calls[i % calls.length]));
  ok("all 30 mixed calls accepted", responses.every(r => r.status === 200));
  const rows = (await get(`/events?project=${PROJ}&type=relay.call`)).events;
  ok("30 relay calls logged as 30 rows", rows.length === 30, `(got ${rows.length})`);
  ok("every row carries seat/tool/card/time", rows.every(e => e.by === "seatA" && Boolean(e.tool) && "card" in e && Number.isFinite(e.ts)),
    `(sample ${JSON.stringify(rows[0] || {})})`);
  ok("each endpoint has five attributed rows", calls.every(([method, path]) =>
    rows.filter(e => e.method === method && e.path === path.split("?")[0]).length === 5));
  ok("card reads carry the requested card", rows.filter(e => e.path === "/card").length === 5 &&
    rows.filter(e => e.path === "/card").every(e => e.card === fixture.id));
  ok("shared send endpoint does not invent the calling tool", rows.filter(e => e.path === "/send").length === 5 &&
    rows.filter(e => e.path === "/send").every(e => e.tool === "POST /send" && e.card === fixture.id));
  ok("rows are monotonic", rows.every((e, i) => i === 0 || e.id > rows[i - 1].id));

  const polling = [];
  for (let i = 0; i < 35; i++) polling.push(await request(operator, "GET", `/tasks?project=${PROJ}`));
  ok("human polling is exempt from the burst limit", polling.every(r => r.status === 200));
  ok("human polling and setup remain unrecorded",
    (await get(`/events?project=${PROJ}&type=relay.call`)).events.length === 30);

  // ── a burst over the limit is refused with a readable 429 ────────────────────────────────────
  const burst = await postJson("/status", { session: "seatA", project: PROJ, status: "burst" });
  ok("31st call refused with 429", burst.status === 429, `(got ${burst.status})`);
  ok("refusal names the limit and when it clears", /burst limit exceeded/.test(burst.json?.error || "") && /30 relay calls in 60s/.test(burst.json?.error || "") && /clears in \d+s/.test(burst.json?.error || ""), `(got ${burst.json?.error})`);
  ok("refusal carries retryAfter", Number.isInteger(burst.json?.retryAfter) && burst.json.retryAfter >= 1);
  const afterBurst = (await get(`/events?project=${PROJ}&type=relay.call&by=seatA`)).events;
  ok("the refused burst is also recorded, flagged refused", afterBurst.length === 31 && afterBurst[30]?.refused === true, `(got ${afterBurst.length})`);

  // ── destructive gates hold whatever the caller shape ─────────────────────────────────────────
  const card = (await postJson("/task", { project: PROJ, title: "no drill", by: "seatB", assignee: "seatB", status: "doing" })).json?.task;
  const cid = card?.id;
  const done = await postJson("/task/update", { id: cid, status: "done", by: "seatB" });
  ok("move to done without a drill line refused 409", done.status === 409 && /no drill line/.test(done.json?.error || ""), `(got ${done.status})`);
  const seatBRows = (await get(`/events?project=${PROJ}&type=relay.call&by=seatB`)).events;
  ok("the refused move is recorded with its card id", seatBRows.some(e => e.tool === "relay_task_move" && e.card === cid), JSON.stringify(seatBRows.map(e => [e.tool, e.card])));

  const prop = await postJson("/propose", { session: "seatB", project: PROJ, scope: "x", condition: "", exclusions: "" });
  ok("proposal without a bound refused 400", prop.status === 400 && /bound/.test(prop.json?.error || ""), `(got ${prop.status})`);
  ok("the refused proposal is recorded as relay_propose", (await get(`/events?project=${PROJ}&type=relay.call&by=seatB`)).events.some(e => e.tool === "relay_propose"));

  // ── a valid bound passes, so the gate is the bound, not the meter ────────────────────────────
  const prop2 = await postJson("/propose", { session: "seatB", project: PROJ, scope: "read own cards", condition: "when assigned", exclusions: "not other projects" });
  ok("a bounded proposal is accepted", prop2.status === 200 && prop2.json?.proposal?.id > 0, `(got ${prop2.status})`);

  const replayPayload = { project: PROJ, title: "one task", by: "seatB", _op: "meter-replay" };
  const first = await postJson("/task", replayPayload);
  const replay = await postJson("/task", replayPayload);
  ok("replayed mutation still returns the same task", first.status === 200 &&
    replay.status === 200 && first.json.task.id === replay.json.task.id);
  const outcome = await request(seatB, "GET", "/_op?id=meter-replay");
  ok("operation lookup still returns committed", outcome.json.status === "committed");
  const replayRows = (await get("/events?type=relay.call&by=seatB")).events;
  ok("replayed calls are each audited", replayRows.filter(e => e.path === "/task").length === 3);
  ok("operation lookup is audited", replayRows.some(e => e.tool === "GET /_op"));

} finally { await hub.stop(); }
ok("hub clean stderr", !/TypeError|ReferenceError|not defined/.test(hub.stderr), hub.stderr.slice(0, 300));

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
