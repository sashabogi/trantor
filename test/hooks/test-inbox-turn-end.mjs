#!/usr/bin/env node
// #18521: exercise the real Stop hook with arrivals between its peek and claim.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { ledgerPaths, readCursor, writeCursor, renderedBefore } from "../../hooks/lib/inbox-ledger.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "inbox-turn-end-"));
const session = "claude-race:trantor";
let active;
const timers = new Set();
const later = (fn, ms) => {
  const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
  timers.add(timer);
};
const hub = createServer((req, res) => {
  let body = ""; req.on("data", chunk => body += chunk);
  req.on("end", () => {
    const u = new URL(req.url, "http://localhost");
    const reply = value => { if (!res.destroyed) { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); } };
    if (u.pathname === "/delivered") {
      active.delivered = Math.max(active.delivered, JSON.parse(body).upTo);
      return reply({ ok: true });
    }
    if (u.pathname !== "/inbox") return reply({ ok: true });
    const state = active;
    const peek = u.searchParams.get("peek") === "1";
    const since = Number(u.searchParams.get("since"));
    // A is visible to the peek. B arrives while that response travels or while the claim travels.
    const messages = state.messages.filter(m => m.id > since);
    const cursor = messages.at(-1)?.id || since;
    const payload = { messages, cursor, deliveredUpTo: state.delivered };
    if (!peek) { state.delivered = cursor; state.consumingReads++; }
    if (peek && !state.scheduled) {
      state.scheduled = true;
      later(() => state.messages.push(state.b), state.offset);
      later(() => reply(payload), 30);
    } else later(() => reply(payload), 30);
  });
});
await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${hub.address().port}`;
let pass = 0, fail = 0;
const check = (name, condition, detail) => { console.log(`${condition ? "PASS" : "FAIL"} ${name}${condition ? "" : `: ${detail}`}`); condition ? pass++ : fail++; };

async function stop(home) {
  const proc = spawn(process.execPath, [join(root, "hooks/stop-inbox.mjs")], {
    cwd: root,
    env: drillEnv({ HOME: home, RELAY_URL: url, RELAY_PROJECT: "trantor", RELAY_SESSION: session, RELAY_STOP_TIMEOUT_MS: "2000" }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let out = "", err = "";
  proc.stdout.on("data", chunk => out += chunk);
  proc.stderr.on("data", chunk => err += chunk);
  const timer = setTimeout(() => proc.kill("SIGKILL"), 10000);
  proc.stdin.end(JSON.stringify({ cwd: root, session_id: "race-sid", stop_hook_active: false }));
  try {
    await new Promise((resolve, reject) => { proc.on("error", reject); proc.on("exit", code => code === 0 ? resolve() : reject(new Error(`hook ${code}: ${err}`))); });
    return JSON.parse(out);
  } finally { clearTimeout(timer); }
}

try {
  // Thirty-one offsets around the peek/claim/stop boundary, plus repeats of the known gap.
  for (const offset of [...Array.from({ length: 31 }, (_, i) => i * 3), ...Array(10).fill(10)]) {
    const home = mkdtempSync(join(work, "home-"));
    const dir = join(home, ".agent-bus"); mkdirSync(dir);
    const paths = ledgerPaths(session, "race-sid", dir), shared = ledgerPaths(session, "", dir);
    writeCursor(paths, 0); writeCursor(shared, 0);
    const message = (id, text) => ({ id, text, from: "peer:trantor", to: session, ts: Date.now() });
    active = { messages: [message(1, "visible-before-stop")], b: message(2, "arrived-at-turn-end"), offset, delivered: 0, scheduled: false, consumingReads: 0 };
    const result = await stop(home);
    check(`offset ${offset}ms: first message blocks and is shown`, result.decision === "block" && result.reason.includes("visible-before-stop"), JSON.stringify(result));
    // This directly exposes the base bug: both files say 2, but the model only received A.
    const shown = result.reason?.includes("arrived-at-turn-end");
    check(`offset ${offset}ms: cursor never skips an unshown direct message`, shown || (readCursor(paths) < 2 && readCursor(shared) < 2),
      `instance=${readCursor(paths)}, shared=${readCursor(shared)}, hub=${active.delivered}, shown=${shown}`);
    check(`offset ${offset}ms: claims the peek snapshot without another consuming read`,
      active.delivered === 1 && active.consumingReads === 0 && !shown, JSON.stringify(active));
    const rendered = renderedBefore(shared, 0, Date.now() + 1);
    check(`offset ${offset}ms: exact local evidence contains only the rendered id`,
      rendered.has(1) && !rendered.has(2), [...rendered].join(","));
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
  }
} finally {
  for (const timer of timers) clearTimeout(timer);
  hub.closeAllConnections();
  await new Promise(resolve => hub.close(resolve));
  rmSync(work, { recursive: true, force: true });
}
console.log(`${pass} passed, ${fail} failed`);
process.exitCode = fail ? 1 : 0;
