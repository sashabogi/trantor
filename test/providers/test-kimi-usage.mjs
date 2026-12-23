#!/usr/bin/env node
// #17895: Kimi's plan usage comes from Kimi Code's own local server, which is always stopped again.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fetchBalances, fmtBalance } from "../../lib/balances.mjs";
import { kimiLimits, kimiProgram, kimiProgramUsage } from "../../lib/kimi-usage.mjs";

const homes = [];
after(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });
const month = "2027-01-01T00:00:00Z", soon = "2026-12-23T15:43:31Z";
const answer = usages => ({ code: 0, msg: "success", data: { kind: "ok", quota: { usages, extraUsage: null } } });
const plan = answer({ limit5h: { usedRatio: 0, resetAt: soon }, monthTotal: { usedRatio: 0.2916, resetAt: month }, monthCode: { usedRatio: 0.5416, resetAt: month } });

// A stand-in for the kimi program: same arguments, same ready line, same path, and it notes its own pid.
function home({ reply = plan, status = 200, act = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "trantor-kimi-usage-"));
  homes.push(dir);
  mkdirSync(join(dir, ".kimi-code", "bin"), { recursive: true });
  mkdirSync(join(dir, ".kimi-code", "credentials"), { recursive: true });
  writeFileSync(join(dir, ".kimi-code", "credentials", "kimi-code.json"), JSON.stringify({ access_token: "expired", refresh_token: "r", expires_at: 1 }));
  writeFileSync(kimiProgram(dir), `#!${process.execPath}
const fs = require("node:fs"), http = require("node:http"), args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));
if (args.slice(0, 3).join(" ") !== "web --json --no-open") process.exit(9);
${act}
http.createServer((req, res) => {
  const known = req.url === "/api/v1/oauth/usage" && req.headers.authorization === "Bearer one-run";
  res.writeHead(known ? ${status} : 401, { "content-type": "application/json" });
  res.end(known ? ${JSON.stringify(JSON.stringify(reply))} : "{}");
}).listen(Number(args[args.indexOf("--port") + 1]), "127.0.0.1", () => {
  console.log("starting"); console.log(JSON.stringify({ origin: "x", token: "one-run" }));
});
`);
  chmodSync(kimiProgram(dir), 0o755);
  return dir;
}
const gone = dir => { try { process.kill(Number(readFileSync(join(dir, "pid"), "utf8")), 0); return false; } catch { return true; } };

test("the tightest limit is the headline, the others are named beside it", async () => {
  const dir = home(), row = await kimiProgramUsage(dir);
  assert.deepEqual([row.remainingPct, row.window, row.resetTime, row.via], [46, "month", month, "Kimi Code"]);
  assert.match(row.detail, /5h 100% left/);
  assert.ok(gone(dir), "the program is stopped after the answer");
});

test("an expired login still gives a number, because Kimi renews it itself", async () => {
  const dir = home(), before = readFileSync(join(dir, ".kimi-code", "credentials", "kimi-code.json"), "utf8");
  const [row] = await fetchBalances({}, { only: ["kimi"], home: dir });
  assert.equal(row.ok, true); assert.equal(row.remainingPct, 46);
  assert.match(fmtBalance(row, Date.parse("2026-12-24T00:00:00Z")), /46% left in month window · resets in 8d/);
  assert.equal(readFileSync(join(dir, ".kimi-code", "credentials", "kimi-code.json"), "utf8"), before, "Trantor writes no login");
});

test("a spent 5 hour limit outranks a half used month", async () => {
  const row = await kimiProgramUsage(home({ reply: answer({ limit5h: { usedRatio: 1, resetAt: soon }, monthCode: { usedRatio: 0.5, resetAt: month } }) }));
  assert.deepEqual([row.remainingPct, row.window, row.resetTime], [0, "5h", soon]);
});

test("signed out, an odd answer or an early exit is an error, never a number", async () => {
  for (const options of [{ status: 401 }, { reply: { code: 0, data: { kind: "error", message: "login" } } }, { reply: answer({ monthCode: { usedRatio: null } }) },
    { act: "process.exit(3);" }]) {
    const dir = home(options);
    await assert.rejects(kimiProgramUsage(dir)); assert.ok(gone(dir), JSON.stringify(options));
    const [row] = await fetchBalances({}, { only: ["kimi"], home: dir });
    assert.equal(row.ok, false); assert.equal(row.remainingPct, undefined);
  }
});

test("a program that ignores the polite stop is ended", async () => {
  const dir = home({ act: 'process.on("SIGTERM", () => {});' });
  assert.equal((await kimiProgramUsage(dir)).remainingPct, 46); assert.ok(gone(dir));
});

test("without Kimi Code on this machine nothing is started", async () => {
  const dir = home(); rmSync(kimiProgram(dir));
  assert.equal(await kimiProgramUsage(dir), null); assert.equal(existsSync(join(dir, "pid")), false);
  assert.deepEqual(kimiLimits(null), []); assert.deepEqual(kimiLimits({ data: { quota: { usages: { limit5h: { usedRatio: "x" } } } } }), []);
});
