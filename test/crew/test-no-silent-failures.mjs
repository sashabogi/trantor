#!/usr/bin/env node
// #14662: unknown failures retain redacted evidence; a live heartbeat with old direct work is a fault.
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { classifyFailure, failureStderrTail, verdictFor } from "../../lib/classify-failure.mjs";
import { seatWorkFlags, seatsView, UNCONSUMED_WORK_MS } from "../../lib/capacity.mjs";
import { drillEnv } from "../drill-env.mjs";
import { whileRunning, stopRunner } from "../lib/drill-waits.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const outDir = join(ROOT, ".agent-bus-out");
mkdirSync(outDir, { recursive: true });
let passed = 0;
const ok = (condition, name, detail = "") => {
  if (!condition) console.error(detail);
  assert.ok(condition, name);
  passed++;
  console.log(`  ✓ ${name}`);
};

console.log("# classifier evidence");
{
  const secret = `KIMI_TOKEN=${"a".repeat(32)}`;
  const text = [...Array.from({ length: 43 }, (_, i) => `noise ${i + 1}`), secret, "mystery: frobnicate failed"].join("\n");
  const tail = failureStderrTail(text);
  ok(tail.split("\n").length === 40 && !tail.includes("noise 5") && tail.includes("noise 6"), "only the last 40 lines survive");
  ok(!tail.includes(secret) && tail.includes("<redacted:KIMI_TOKEN>"), "key material is redacted before storage");
  const failure = classifyFailure(1, text);
  ok(failure.reason === "crashed" && failure.stderrTail === tail, "an unmatched error returns its redacted tail");
  ok(verdictFor(1, 1, false, text).includes("mystery: frobnicate failed"), "the verdict names the real tail");
  const kimi = classifyFailure(1, "error: failed to run prompt: APIProviderQuotaExhaustedError");
  ok(kimi.reason === "exhausted" && kimi.matched === "apiproviderquotaexhaustederror", "Kimi's real signature-only quota error is named");
}

console.log("# online-but-turnless seat flags");
{
  const nowMs = 2_000_000_000_000;
  const session = "kimi-9:trantor";
  const old = { id: 9, from: "host:trantor", to: session, ts: nowMs - UNCONSUMED_WORK_MS - 1, text: "Contract #14662" };
  const stuck = seatWorkFlags({ messages: [old], session, deliveredUpTo: 0, nowMs, online: true });
  ok(stuck.fault === "alive-but-turnless" && stuck.flags.includes("unconsumed-work") && stuck.unconsumedWork.count === 1,
    "an online seat with direct work older than 30 minutes is faulty");
  ok(seatWorkFlags({ messages: [old], session, deliveredUpTo: 0, nowMs, online: false }).flags.length === 0,
    "an offline seat is offline, not mislabeled alive-but-turnless");
  ok(seatWorkFlags({ messages: [{ ...old, ts: nowMs - UNCONSUMED_WORK_MS }], session, deliveredUpTo: 0, nowMs, online: true }).flags.length === 0,
    "exactly 30 minutes does not cross the greater-than threshold");
  ok(seatWorkFlags({ messages: [old], session, deliveredUpTo: 9, nowMs, online: true }).unconsumedWork === null,
    "the delivery high-water mark consumes the message");
  const ignored = [
    { ...old, id: 10, to: "all" }, { ...old, id: 11, wake: false },
    { ...old, id: 12, kind: "status" }, { ...old, id: 13, kind: "receipt" },
  ];
  ok(seatWorkFlags({ messages: ignored, session, deliveredUpTo: 0, nowMs, online: true }).unconsumedWork === null,
    "broadcasts, FYI context, statuses and receipts never manufacture a fault");
  const rows = seatsView({ peers: { [session]: { project: "trantor", lastSeen: nowMs - 1000, deliveredUpTo: 0 } },
    lastRows: [{ ts: nowMs - 2000, persona: "kimi-9", project: "trantor", outcome: "api-error", verdict: "unknown", stderrTail: "real cause" }],
    messages: [old], nowMs, onlineMs: 300000 });
  ok(rows[0].fault === "alive-but-turnless" && rows[0].lastTurn.stderrTail === "real cause", "capacity seat rows carry both the fault and failure evidence");
}

const work = mkdtempSync(join(outDir, "no-silent-failures-"));
const home = join(work, "home");
const project = "tt-nosilent";
const session = `kimi:${project}`;
const taskUpdates = [];
const sends = [];
let pollServed = false;
let ledger;
const hub = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const path = new URL(req.url, "http://x").pathname;
    const reply = value => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.method === "POST" && path === "/task/update") { taskUpdates.push(JSON.parse(body)); return reply({ ok: true }); }
    if (req.method === "POST" && path === "/send") { sends.push(JSON.parse(body)); return reply({ ok: true, id: sends.length }); }
    if (path === "/card") return reply({ id: 14662, task: { id: 14662, status: "doing", log: [] } });
    if (path === "/poll") {
      if (!pollServed) {
        pollServed = true;
        return reply({ messages: [{ id: 1, from: `host:${project}`, to: session, project, ts: Date.now(), text: "Contract #14662: exercise the unknown failure" }], cursor: 1 });
      }
      return reply({ messages: [], cursor: 1 });
    }
    if (path === "/lessons") return reply({ lessons: [] });
    if (path === "/contracts") return reply({ contracts: [] });
    if (path === "/capacity") return reply({ ts: Date.now(), seats: [{ session, online: true, model: "kimi", fault: "alive-but-turnless",
      unconsumedWork: { count: 2, ageMs: 31 * 60e3 }, lastTurn: { outcome: "api-error", ageMs: 1000, stderrTail: "mystery: frobnicate failed" } }] });
    return reply({ ok: true, peers: [], messages: [], cursor: 0 });
  });
});
await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${hub.address().port}`;
const fakebin = join(work, "bin");
mkdirSync(fakebin, { recursive: true });
const fake = join(fakebin, "kimi");
writeFileSync(fake, `#!/bin/sh
if grep -q "NEW BUS MESSAGE" "$HOME/.agent-bus/turn-kimi-${project}.txt"; then
  i=1; while [ $i -le 43 ]; do echo "noise $i"; i=$((i+1)); done
  echo "KIMI_TOKEN=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  echo "mystery: frobnicate failed"
  exit 1
fi
echo "kickoff completed with a substantive answer that is long enough to pass the runner's output floor and leave the seat ready."
exit 0
`);
chmodSync(fake, 0o755);
mkdirSync(join(home, ".agent-bus"), { recursive: true });
const runner = spawn(process.execPath, [join(ROOT, "bin", "crew-runner.mjs"), "kimi", work], {
  cwd: ROOT,
  env: { ...drillEnv(), HOME: home, PATH: `${fakebin}:${process.env.PATH}`, RELAY_URL: base,
    RELAY_AGENT: "kimi", RELAY_PROJECT: project, CREW_KICKOFF: "say hi and end your turn", CREW_MODEL: "" },
  stdio: "ignore",
});
try {
  await whileRunning(runner, () => taskUpdates.some(update => /unrecognized error/.test(update.note || "")), "the card note about the unknown error");
  const noted = taskUpdates.find(update => /unrecognized error/.test(update.note || ""));
  ok(noted?.id === 14662 && noted.note.includes("mystery: frobnicate failed"), "the real runner posts the unknown error to its card", JSON.stringify(taskUpdates));
  ok(noted && !noted.note.includes("aaaaaaaa") && noted.note.includes("<redacted:KIMI_TOKEN>"), "the card note is redacted");
  ledger = readFileSync(join(home, ".agent-bus", "logs", `kimi-${project}.jsonl`), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  const failed = ledger.find(row => row.outcome === "api-error" && row.card === 14662);
  ok(failed?.stderrTail?.includes("mystery: frobnicate failed") && failed.stderrTail.split("\n").length === 40,
    "the real telemetry row keeps the 40-line tail", JSON.stringify(failed));
  ok(failed && !failed.stderrTail.includes("aaaaaaaa") && failed.verdict.includes("redacted stderr tail"),
    "telemetry and its verdict preserve only redacted evidence");
} finally {
  await stopRunner(runner);
}

const cli = await new Promise(resolve => {
  const child = spawn(process.execPath, [join(ROOT, "bin", "capacity.mjs")], {
    cwd: ROOT,
    env: { ...drillEnv(), HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: base, CLAUDE_PROJECT_DIR: work, TRANTOR_NO_UPDATE_CHECK: "1" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stderr.on("data", chunk => { err += chunk; });
  child.on("exit", code => resolve({ code, out, err }));
});
ok(cli.code === 0 && cli.out.includes("FAULT alive-but-turnless: 2 direct message(s) unconsumed for 31m ago"),
  "trantor capacity prints the alive-but-turnless fault", cli.err || cli.out);
ok(cli.out.includes("redacted stderr tail:") && cli.out.includes("mystery: frobnicate failed"),
  "trantor capacity prints the retained failure cause", cli.err || cli.out);

await new Promise(resolve => hub.close(resolve));
rmSync(work, { recursive: true, force: true });
console.log(`\nno-silent-failures: ${passed} passed`);
