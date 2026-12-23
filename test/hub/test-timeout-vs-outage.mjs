#!/usr/bin/env node
import "../isolate-bus.mjs";
// Timeouts and unavailable hubs need different diagnostics so callers can respond correctly.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
let pass = 0, fail = 0;
const ok = (n, c, e = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${e ? " — " + e : ""}`); } };

const { signedGet } = await import(`${ROOT}/hooks/lib/api.mjs`);

// A hub that is UP but does not answer the first read until its caller has given up. This is the
// real /tasks case, not a simulation of a broken server.
let held = null;
const answer = res => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ tasks: [] })); };
const slow = createServer((req, res) => { if (held) answer(res); else held = res; });
await new Promise(r => slow.listen(0, "127.0.0.1", r));
const slowPort = slow.address().port;

console.log("\n# a healthy-but-slow hub reads as a TIMEOUT, never as an outage");
{
  const r = await signedGet(`http://127.0.0.1:${slowPort}/tasks`, { timeoutMs: 80 });
  answer(held);
  ok("the read fails", r.ok === false);
  ok("status stays 0, so every existing caller is unaffected", r.status === 0, String(r.status));
  ok("it is flagged as a TIMEOUT", r.timedOut === true, JSON.stringify(r));
  ok("the reason names the budget it blew", /timed out after 80ms/.test(r.reason || ""), r.reason);
  ok("it does NOT claim the hub is unreachable", !/unreachable/.test(r.reason || ""), r.reason);
}

console.log("\n# the same read inside its budget still succeeds");
{
  const r = await signedGet(`http://127.0.0.1:${slowPort}/tasks`, { timeoutMs: 5000 });
  ok("an answer within the budget is a 200", r.ok === true && r.status === 200, `ok=${r.ok} status=${r.status}`);
  ok("and carries no timeout flag", !r.timedOut);
}
slow.close();

console.log("\n# a genuinely DOWN hub is still reported as unreachable, not as a timeout");
{
  // Port 1 is reserved and refuses immediately — a connection refusal, not a slow answer.
  const r = await signedGet("http://127.0.0.1:1/tasks", { timeoutMs: 3000 });
  ok("the read fails", r.ok === false);
  ok("it is NOT flagged as a timeout", r.timedOut !== true, JSON.stringify(r));
  ok("the reason is not a timeout message", !/timed out/.test(r.reason || ""), r.reason);
  ok("the two cases are distinguishable at all — the whole point",
    r.timedOut !== true, `outage reason: ${r.reason}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
