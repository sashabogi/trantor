#!/usr/bin/env node
// #15466: the hub meters + audits each relay call (seat, tool, card, time), not each script, so a
// code-mode seat that fires dozens of calls in one exec still lands one attributed row per call.
// A per-seat burst over the limit is refused with a readable 429, and the destructive gates
// (move-to-done needs a drill line; a proposal needs its bound) hold whatever the caller shape.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestHub } from "../lib/test-hub.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${detail}`); } };

console.log("# trantor relay-meter tests");

const dir = mkdtempSync(join(tmpdir(), "trantor-relaymeter-"));
const hub = await startTestHub({ dir, env: { RELAY_BURST_LIMIT: "30" } });
try {
  const base = hub.base;
  const PROJ = "relaymeter";
  const post = (p, b) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
  const get = (p) => fetch(base + p).then(r => r.json());
  const postJson = (p, b) => post(p, b).then(async r => ({ status: r.status, json: await r.json() }));

  await post("/register", { session: "seatA", project: PROJ, status: "working" });

  // ── 30 relay calls from one simulated script → 30 attributed audit rows ──────────────────────
  for (let i = 0; i < 30; i++) await post("/status", { session: "seatA", project: PROJ, status: `call ${i}` });
  const rows = (await get(`/events?project=${PROJ}&type=relay.call`)).events;
  ok("30 relay calls logged as 30 rows", rows.length === 30, `(got ${rows.length})`);
  ok("every row carries seat/tool/card/time", rows.every(e => e.by === "seatA" && e.tool === "relay_status" && "card" in e && Number.isFinite(e.ts)),
    `(sample ${JSON.stringify(rows[0] || {})})`);
  ok("rows are monotonic", rows.every((e, i) => i === 0 || e.id > rows[i - 1].id));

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
} finally { await hub.stop(); }
ok("hub clean stderr", !/TypeError|ReferenceError|not defined/.test(hub.stderr), hub.stderr.slice(0, 300));

console.log(`\n${fail === 0 ? "PASS" : "FAIL"} — ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
