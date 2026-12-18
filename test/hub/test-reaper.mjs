#!/usr/bin/env node
// Exercise owner recovery and manual triage against real hubs with short reaper windows.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captureStatus } from "../../lib/capture/status.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ ${name} ${detail}`); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const mk = (base) => ({
  post: (p, b) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(r => r.json()),
  get: (p) => fetch(base + p).then(r => r.json()),
});

console.log("# trantor stale-card reaper + sweep tests");

// ── Hub A: the automatic reaper (offline owner → stale; focus → done) with tiny windows ─────────────
const hubA = await startTestHub({
  env: { RELAY_ONLINE_MS: "250", RELAY_REAP_GRACE_MS: "250", RELAY_FOCUS_OFFLINE_MS: "250", RELAY_REAP_INTERVAL_MS: "120" },
});
try {
  const A = mk(hubA.base); const PROJ = "reapA";
  const tasksFor = async (proj = PROJ) => (await A.get(`/tasks?project=${proj}`)).tasks;

  // an offline-owner crew work card → stale (owner "codex:reapA" is touched at create, then lapses offline)
  const c = await A.post("/task", { project: PROJ, title: "abandoned crew work", status: "doing", assignee: "codex:reapA", by: "codex:reapA" });
  ok("work card starts doing", c?.task?.status === "doing", `(got "${c?.task?.status}")`);
  const wid = c?.task?.id;

  // testing is a declared wait for the operator; even an offline owner cannot make it stale
  const t = await A.post("/task", { project: PROJ, title: "waiting for operator drill", status: "testing", assignee: "glm:reapA", by: "glm:reapA" });
  ok("operator drill starts testing", t?.task?.status === "testing", `(got "${t?.task?.status}")`);
  const tid = t?.task?.id;

  // a focus card for a session that will go offline
  await A.post("/focus", { session: "host:reapA", project: PROJ, title: "focus work that ends", by: "host:reapA" });
  let f = (await tasksFor()).filter(t => t.source === "session");
  ok("focus card starts doing", f[0]?.status === "doing", `(got "${f[0]?.status}")`);

  // wait past ONLINE_MS + REAP_GRACE_MS + a couple reaper ticks — NO reads that could trigger prunePeers
  await sleep(900);
  const after = await tasksFor();
  const work = after.find(t => t.id === wid);
  ok("offline-owner doing card → stale", work?.status === "stale", `(got "${work?.status}")`);
  ok("reaped card records the move in history", (work?.history || []).some(h => h.to === "stale" && h.by === "reaper"));
  const reaperLog = (work?.log || []).find(l => l.by === "reaper");
  ok("reaped card log names the reason", reaperLog?.text.includes("owner offline → stale"), `(got "${reaperLog?.text}")`);
  ok("reaped card log records owner last seen", reaperLog?.text.includes("owner last seen"), `(got "${reaperLog?.text}")`);
  const testing = after.find(t => t.id === tid);
  ok("offline-owner testing card stays in testing", testing?.status === "testing", `(got "${testing?.status}")`);
  ok("testing card has no reaper stale log", !(testing?.log || []).some(l => l.by === "reaper"));
  f = after.filter(t => t.source === "session");
  ok("focus card auto-closed to done by the reaper (no /peers read)", f[0]?.status === "done", `(got "${f[0]?.status}")`);
  const bundle = mkdtempSync(join(tmpdir(), "capture-reap-"));
  try {
    writeFileSync(join(bundle, "handoff.json"), JSON.stringify({ project: PROJ, tickets: { ticket: { card: wid } } }));
    const request = async path => ({ status: 200, body: await A.get(path) });
    const poll = async () => (await captureStatus({ bundle, request })).tickets[0];
    const stalled = await poll();
    ok("Capture preserves doing and signals stalled", stalled.status === "doing" && stalled.stalled === true);
    const legacy = await captureStatus({ bundle, request: async path => path.startsWith("/capture/status")
      ? { status: 200, body: { cards: [{ id: wid, status: "stale", thread: [1] }] } }
      : request(path) });
    ok("older hub status gets history without losing thread", legacy.tickets[0].stalled && legacy.tickets[0].status === "doing" && legacy.tickets[0].thread[0] === 1);
    await A.post("/register", { session: "codex:reapA", project: PROJ });
    await sleep(190);
    const returned = (await tasksFor()).find(task => task.id === wid);
    ok("returning owner restores doing and clears reaped marker", returned.status === "doing" && !returned._reaped);
    ok("recovery recorded in history", returned.history.at(-1).from === "stale" && returned.history.at(-1).to === "doing");
    const active = await poll();
    ok("Capture clears stalled on recovery", active.status === "doing" && !active.stalled);
  } finally { rmSync(bundle, { recursive: true, force: true }); }
} catch (e) { fail++; console.log("  ✗ hubA threw:", e?.message || e, hubA.stderr ? `\n  stderr: ${hubA.stderr.slice(-300)}` : ""); }
finally { await hubA.stop(); }

// ── Hub B: the reaper must NOT touch a card whose owner is still ONLINE ──────────────────────────────
const hubB = await startTestHub({
  env: { RELAY_ONLINE_MS: "8000", RELAY_TODO_STALE_MS: "100", RELAY_REAP_GRACE_MS: "200", RELAY_REAP_INTERVAL_MS: "120" },
});
try {
  const B = mk(hubB.base); const PROJ = "reapB";
  const c = await B.post("/task", { project: PROJ, title: "a live long-running task", status: "doing", assignee: "codex:reapB", by: "codex:reapB" });
  const wid = c?.task?.id;
  const queued = await B.post("/task", { project: PROJ, title: "old todo", status: "todo", assignee: "codex:reapB", by: "codex:reapB" });
  // owner stays online (ONLINE_MS 8s ≫ test); grace is 200ms so the reaper WILL consider it, and must skip it
  await sleep(700);
  const tasks = (await B.get(`/tasks?project=${PROJ}`)).tasks;
  const expired = tasks.find(t => t.id === queued.task.id);
  ok("an online owner does not reverse age expiry", expired.status === "stale" && expired.history.filter(move => move.to === "stale").length === 1);
  const work = tasks.find(t => t.id === wid);
  ok("online-owner doing card is NOT reaped (live long task safe)", work?.status === "doing", `(got "${work?.status}")`);
} catch (e) { fail++; console.log("  ✗ hubB threw:", e?.message || e, hubB.stderr ? `\n  stderr: ${hubB.stderr.slice(-300)}` : ""); }
finally { await hubB.stop(); }

// ── Hub C: manual /sweep — preview (dryRun), real move, project scoping, and triage OUT of stale ─────
// Keep owners online through multiple reaper ticks after the manual sweep.
const hubC = await startTestHub({
  env: { RELAY_ONLINE_MS: "999999", RELAY_REAP_GRACE_MS: "999999", RELAY_REAP_INTERVAL_MS: "100" },
});
try {
  const C = mk(hubC.base);
  // project A: 2 doing + 1 testing + 1 done + 1 todo ; project B: 1 doing (must be untouched by a scoped sweep)
  await C.post("/task", { project: "swA", title: "doing one", status: "doing", assignee: "codex:swA", by: "codex:swA" });
  await C.post("/task", { project: "swA", title: "doing two", status: "doing", assignee: "glm:swA", by: "glm:swA" });
  await C.post("/task", { project: "swA", title: "testing one", status: "testing", assignee: "kimi:swA", by: "kimi:swA" });
  await C.post("/task", { project: "swA", title: "already done", status: "done", assignee: "codex:swA", by: "codex:swA" });
  await C.post("/task", { project: "swA", title: "still queued", status: "todo", assignee: "codex:swA", by: "codex:swA" });
  await C.post("/task", { project: "swB", title: "other project doing", status: "doing", assignee: "codex:swB", by: "codex:swB" });

  // dryRun on project swA (olderMs:0 → everything doing/testing qualifies) — 3 candidates, NOTHING changes
  const dry = await C.post("/sweep", { project: "swA", olderMs: 0, dryRun: true });
  ok("dryRun reports the 3 doing/testing candidates", dry?.count === 3, `(got ${dry?.count})`);
  ok("dryRun changes nothing", dry?.dryRun === true);
  let swA = (await C.get("/tasks?project=swA")).tasks;
  ok("after dryRun no card is stale yet", swA.filter(t => t.status === "stale").length === 0);

  // real sweep of swA
  const real = await C.post("/sweep", { project: "swA", olderMs: 0, by: "host:swA" });
  ok("real sweep stales 3 cards", real?.swept === 3, `(got ${real?.swept})`);
  await sleep(250);
  swA = (await C.get("/tasks?project=swA")).tasks;
  ok("both doing cards are now stale", swA.filter(t => t.status === "stale").length === 3);
  ok("the done card is untouched", swA.find(t => t.title === "already done")?.status === "done");
  ok("the todo card is untouched", swA.find(t => t.title === "still queued")?.status === "todo");

  // project scoping: swB's doing card must be untouched by the swA sweep
  const swB = (await C.get("/tasks?project=swB")).tasks;
  ok("a different project's card is NOT swept", swB.find(t => t.title === "other project doing")?.status === "doing", `(got "${swB[0]?.status}")`);

  // triage: a stale card can be re-queued to todo and closed to done via /task/update
  const staleId = swA.find(t => t.status === "stale")?.id;
  const requeued = await C.post("/task/update", { id: staleId, status: "todo", by: "host:swA" });
  ok("stale card can be re-queued to todo", requeued?.task?.status === "todo", `(got "${requeued?.task?.status}")`);
  const staleId2 = swA.filter(t => t.status === "stale").map(t => t.id).find(id => id !== staleId);
  // #6452: done needs a drill line even at triage; a discard says so on the note
  const discarded = await C.post("/task/update", { id: staleId2, status: "done", by: "host:swA", note: "Drill: none — stale card discarded at triage, nothing shipped" });
  ok("stale card can be discarded to done", discarded?.task?.status === "done", `(got "${discarded?.task?.status}")`);
} catch (e) { fail++; console.log("  ✗ hubC threw:", e?.message || e, hubC.stderr ? `\n  stderr: ${hubC.stderr.slice(-300)}` : ""); }
finally { await hubC.stop(); }

console.log(fail ? `\n${fail} FAILED` : "\nALL PASS");
process.exit(fail ? 1 : 0);
