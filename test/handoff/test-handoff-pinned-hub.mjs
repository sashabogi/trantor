#!/usr/bin/env node
// #14854 regression. The handoff path (GET /catchup, GET /verify-gates, POST /handoff) went to the
// retired loopback hub because hooks/lib/handoff.mjs resolved its hub without the project pin. With
// ~/.agent-bus/config.json pinning "demo" to a hub, every one of those calls must land there.
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let pass = 0, fail = 0;
const ok = (c, name) => { c ? pass++ : fail++; console.log(`  ${c ? "✓" : "✗"} ${name}`); };

const work = mkdtempSync(join(tmpdir(), "trantor-14854-"));
const busDir = join(work, ".agent-bus");
mkdirSync(busDir, { recursive: true });
const projectDir = join(work, "demo");
mkdirSync(projectDir, { recursive: true });

const seen = [];
const server = createServer((req, res) => {
  seen.push(`${req.method} ${req.url.split("?")[0]}`);
  req.resume();
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ ok: true, tasks: [], gates: [], handoffs: [] }));
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const pinned = `http://127.0.0.1:${server.address().port}`;
writeFileSync(join(busDir, "config.json"), JSON.stringify({ hubs: { demo: pinned } }));

// RELAY_URL must NOT be set: it would override the pin and hide the bug.
const env = { ...drillEnv(), HOME: work, AGENT_BUS_DIR: busDir, RELAY_DATA_DIR: work, TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_CARD: "0" };
delete env.RELAY_URL;

console.log("# handoff hub calls use the project's pinned hub (#14854)");
try {
  const src = `
    import { writeHandoff, relayUrl } from "${ROOT}/hooks/lib/handoff.mjs";
    writeHandoff(${JSON.stringify({ projectDir, projectName: "demo", sessionId: "", transcript: "", trigger: "manual-baton", summary: "## Work\nx", force: true })});
    console.log(relayUrl("demo"));
  `;
  // Async spawn: the fake hub lives in THIS process, so the child must not block our event loop.
  const out = await new Promise((resolve, reject) =>
    execFile(process.execPath, ["--input-type=module", "-e", src], { encoding: "utf8", cwd: ROOT, env, timeout: 60000 },
      (e, so) => e ? reject(e) : resolve(so.trim().split("\n").pop())));
  ok(out === pinned, `relayUrl("demo") is the pinned hub (${out})`);
  ok(seen.includes("GET /catchup"), `GET /catchup landed on the pinned hub (${seen.join(", ")})`);
  ok(seen.includes("GET /verify-gates"), "GET /verify-gates landed on the pinned hub");
  ok(seen.includes("POST /handoff"), "POST /handoff landed on the pinned hub");
} finally {
  server.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
