#!/usr/bin/env node
// Peer identity tests: /register carries llm+model, /peers returns them — WHO is
// working and on WHAT model is now a bus fact, not a guess.
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (c, name) => { c ? pass++ : fail++; console.log(`  ${c ? "✓" : "✗"} ${name}`); };


const mk = (base) => ({
  post: (p, b) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(r => r.json().then(j => ({ status: r.status, ...j }))),
  get: (p) => fetch(base + p).then(r => r.json()),
});

console.log("# peer identity tests");

const hub = await startTestHub({ env: { RELAY_AUTH: "off" } });
try {
  const A = mk(hub.base);

  // --- peer identity: llm + model ride registration ---
  await A.post("/register", { session: "host:resident", project: "resident", status: "working", llm: "claude", model: "claude-fable-5" });
  await A.post("/register", { session: "deepseek:resident", project: "resident", llm: "deepseek", model: "deepseek-v4-flash" });
  const peers = await A.get("/peers");
  const me = (peers.peers ?? []).find(p => p.session === "host:resident");
  const ds = (peers.peers ?? []).find(p => p.session === "deepseek:resident");
  ok(me?.llm === "claude" && me?.model === "claude-fable-5", "orchestrator peer carries llm + model");
  ok(ds?.llm === "deepseek" && ds?.model === "deepseek-v4-flash", "crew peer carries llm + model");
  await A.post("/register", { session: "host:resident", project: "resident" });
  const peers2 = await A.get("/peers");
  const me2 = (peers2.peers ?? []).find(p => p.session === "host:resident");
  ok(me2?.model === "claude-fable-5", "a heartbeat without model does not erase the known model");
} catch (e) { fail++; console.log(`  ✗ ${e.message}`); }
finally { await hub.stop(); }

// ── warn mode NEVER blocks — it annotates ─────────────────────────────────────────────────────────
// The local-hub incident: a restarted hub 401'd signed requests from a not-yet-enrolled identity
// while UNSIGNED requests passed — warn mode punished exactly the clients doing the right thing.
try {
  const dir2 = mkdtempSync(join(tmpdir(), "trantor-warn-"));
  mkdirSync(join(dir2, ".agent-bus"), { recursive: true });
  const hub2 = await startTestHub({ env: { RELAY_AUTH: "warn" } });
  const { loadOrCreate, signRequest } = await import(join(ROOT, "lib/identity.mjs"));
  process.env.AGENT_BUS_DIR = join(dir2, ".agent-bus");
  const id = loadOrCreate("stranger@test", "human");
  const sig = signRequest(id, { method: "GET", path: "/tasks" });
  const r = await fetch(`${hub2.base}/tasks`, { headers: sig });
  ok(r.status === 200, "warn mode: a SIGNED request from an unknown identity passes (annotated, not blocked)");
  const r2 = await fetch(`${hub2.base}/tasks`);
  ok(r2.status === 200, "warn mode: unsigned still passes");
  await hub2.stop();
} catch (e) { fail++; console.log(`  ✗ warn mode: ${e.message}`); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
