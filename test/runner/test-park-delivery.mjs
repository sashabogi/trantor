// #17932: what a quota-parked seat does with messages: a refused receipt is sent again, a refused attempt stays the
// same quiet wait, and a cancel arriving with new work does not start a turn.
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { drillEnv } from "../drill-env.mjs";
import { killRunner, spawnRunner } from "../lib/runner-process.mjs";
import { readSeatState as readSeat } from "../../lib/seat-state.mjs";
import { eventually } from "../lib/waits.mjs";

const NOW = Date.now(), HOUR = 3_600_000, MINUTE = 60_000, NEVER = Number.MAX_SAFE_INTEGER;
const project = "tt-park-delivery", session = `codex:${project}`, owner = "owner@fixture";
const out = resolve(".agent-bus-out");
mkdirSync(out, { recursive: true });
const contract = (id, text, more = {}) => ({ id, from: owner, to: session, project, text, ts: NOW, ...more });

/// Each step answers one poll with messages after moving the clock; the drill ends at the poll after the last.
async function drill({ steps, park, rows = [], refuse = () => false, says = "You exceeded your current quota: 429 insufficient_quota", okFrom = Infinity }) {
  const root = mkdtempSync(join(out, "park-delivery-"));
  const home = join(root, "home"), work = join(root, "work"), bin = join(root, "bin");
  for (const dir of [join(home, ".agent-bus"), work, bin]) mkdirSync(dir, { recursive: true });
  const clockFile = join(root, "now"), turns = join(root, "turns"), clock = join(root, "clock.mjs"), loader = join(root, "loader.mjs");
  let now = NOW;
  writeFileSync(clockFile, String(now));
  writeFileSync(clock, `import { register } from 'node:module'; import { readFileSync } from 'node:fs';
const real = Date.now, started = real();
Date.now = () => Number(readFileSync(${JSON.stringify(clockFile)}, 'utf8')) + real() - started; register(${JSON.stringify(loader)}, import.meta.url);`);
  writeFileSync(loader, `export async function load(url, context, next) {
    if (!url.endsWith('/lib/balances.mjs')) return next(url, context);
    return { format: 'module', shortCircuit: true, source: 'export * from ' + JSON.stringify(url + '?real') + '; export async function fetchBalances() { return ' + ${JSON.stringify(JSON.stringify(rows))} + '; }' };
  }`);
  writeFileSync(join(bin, "codex"), `#!/bin/sh\necho turn >> "${turns}"\nif [ "$(wc -l < "${turns}")" -ge ${okFrom === Infinity ? 999 : okFrom} ]; then echo "The requested work is finished and its result is reported to the one who asked for it, with all the checks that were run."; exit 0; fi\necho "${says}" >&2\nexit 1\n`, { mode: 0o755 });
  const sends = [], states = [], left = [...steps];
  const count = () => existsSync(turns) ? readFileSync(turns, "utf8").trim().split("\n").length : 0;
  const turnsAtPoll = [];
  let cursor = 1, done = false;
  const hub = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const path = new URL(req.url, "http://fixture").pathname;
      const reply = (data, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      if (path === "/send") {
        const message = JSON.parse(body);
        const refused = refuse(message, sends);
        sends.push({ ...message, refused });
        return refused ? reply({ error: "not allowed right now" }, 403) : reply({ ok: true, id: 1000 + sends.length });
      }
      if (path === "/register") states.push(JSON.parse(body).status);
      if (path === "/poll") {
        turnsAtPoll.push(count());
        const step = left.shift();
        if (!step) { done = true; return; }
        now += step.after || 0;
        writeFileSync(clockFile, String(now));
        cursor = Math.max(cursor, ...(step.messages || []).map(m => m.id));
        return reply({ cursor, messages: step.messages || [] });
      }
      if (path === "/peers") return reply({ peers: [] });
      if (path === "/inbox") return reply({ cursor, messages: [] });
      return reply({ ok: true, messages: [], links: [], lessons: [], events: [], contracts: [] });
    });
  });
  await new Promise(listening => hub.listen(0, "127.0.0.1", listening));
  const runner = spawnRunner(["--import", clock, "bin/crew-runner.mjs", "codex", work, "--await-contract"], {
    cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
    env: drillEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_PROJECT: project,
      RELAY_AGENT: "codex", TRANTOR_NO_WORKTREE: "1", TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_NO_DESKTOP_NOTIFY: "1",
      TRANTOR_SECRETS_BACKEND: "file", CREW_RELEASE_STATE: JSON.stringify({ cursor: 1, lastTurnAt: NOW, retryAt: park?.until || 0, parkState: park, attempted: [] }) }),
  });
  let output = "";
  for (const stream of [runner.stdout, runner.stderr]) stream.on("data", chunk => { output += chunk; });
  try {
    await eventually(() => {
      if (done) return true;
      throw new Error(`${left.length} step(s) left, runner exit ${runner.exitCode}: ${output.slice(-1500)}`);
    }, "the runner to come back for the poll after the last step");
    return { sends, states, output, turns: count(), turnsAtPoll, seat: readSeat(join(home, ".agent-bus"), "codex", project) };
  } finally {
    await killRunner(runner);
    hub.closeAllConnections();
    await new Promise(closed => hub.close(closed));
    rmSync(root, { recursive: true, force: true });
  }
}
const parked = more => ({ reason: "exhausted", until: NEVER, ts: NOW - HOUR, held: 0, bounded: false, ...more });
const toOwner = sends => sends.filter(m => m.to === owner);
let failed = 0;
async function check(name, body) {
  try { await body(); console.log(`  PASS  ${name}`); }
  catch (error) { failed++; console.log(`  FAIL  ${name}: ${error.message}`); }
}

await check("a receipt the hub refused is sent again until it lands, then never again", async () => {
  const { sends, turns } = await drill({ park: parked({ until: NOW + 9 * HOUR }), steps: [{ messages: [contract(77, "contract: inspect")] }, {}, {}, {}],
    refuse: (message, before) => message.to === owner && before.filter(m => m.to === owner).length < 2 });
  assert.equal(turns, 0);
  assert.deepEqual(toOwner(sends).map(m => [m.re, m.refused]), [[77, true], [77, true], [77, false]]);
});

await check("a balance that says room and a provider that says no stay one quiet wait", async () => {
  const room = [{ provider: "codex", kind: "windows", ok: true, windows: [{ usedPct: 40 }] }];
  const { sends, turns, output } = await drill({ park: parked({ quotaCheckAt: NOW + HOUR }), rows: room,
    steps: [{ messages: [contract(77, "contract: inspect")] }, { after: HOUR }, { after: HOUR }, { after: HOUR + MINUTE }, { after: HOUR }, { after: HOUR }] });
  assert.equal(turns, 2, `one attempt after an hour and one two hours later\n${output.slice(-2500)}`);
  assert.equal(toOwner(sends).length, 1, JSON.stringify(toOwner(sends)));
  assert.match(toOwner(sends)[0].text, /parked \(exhausted\).*held for delivery/);
  const room2 = sends.filter(m => m.to === "all" && /PARKED|recovered|FAILED|DOWN/.test(m.text));
  assert.deepEqual(room2, [], "the room already knows about this wait");
});

await check("a cancel and a new contract in one batch do not start a turn while parked", async () => {
  const { turns, output } = await drill({ park: parked({ until: NOW + 9 * HOUR }), steps: [{ messages: [contract(77, "contract: first")] },
    { messages: [contract(78, "cancel", { re: 77 }), contract(79, "contract: second")] }, {}, {}] });
  assert.equal(turns, 0, output.slice(-1500));
});

// #19040: "too many requests" while the plan has quota left is a short brake; a used-up plan parks until its reset.
const BUSY = "ERROR: exceeded retry limit, last status: 429 Too Many Requests";
const week = (usedPct, resetsAt) => [{ provider: "codex", kind: "windows", ok: true, windows: [{ name: "week", usedPct, resetsAt }] }];
const ask = { messages: [contract(77, "contract: inspect")] };
const alarms = sends => sends.filter(m => /PARKED|DOWN|FAILED|swap/.test(m.text));

await check("a 429 at 27% used waits 1, 2, 5, 10, 10 minutes and then finishes the work by itself", async () => {
  const waits = [1, 2, 5, 10, 10];
  const steps = [ask, ...waits.flatMap(minutes => [{ after: minutes * MINUTE - 20_000 }, { after: 20_000 }]), {}];
  const { sends, states, turnsAtPoll, seat, output } = await drill({ park: null, rows: week(27, NOW + 90 * HOUR), says: BUSY, okFrom: 6, steps });
  // Turns run by each poll: none before a wait is over, one right after it.
  assert.deepEqual(turnsAtPoll.slice(1, 12), [1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6], output.slice(-2500));
  assert.equal(seat.park, null);
  assert.deepEqual(alarms(sends), []);
  const told = toOwner(sends).filter(m => /too many requests/.test(m.text));
  assert.equal(told.length, 1, "the one who asked hears it once");
  assert.match(told[0].text, /plan still has quota \(27% used\)\. Waiting 1 minute, then going on by itself/);
  assert.ok(states.some(status => /^waiting · too many requests.*Waiting 5 minutes/.test(status)), JSON.stringify(states));
  assert.equal(seat.wake.length, 0, "the contract is done");
});

await check("the same 429 at 100% parks until the reset of the plan", async () => {
  const reset = NOW + 9 * HOUR;
  const { turns, seat, output } = await drill({ park: null, rows: week(100, reset), says: BUSY, steps: [ask, { after: HOUR }, { after: HOUR }] });
  assert.equal(turns, 1, output.slice(-1500));
  assert.deepEqual([seat.park.reason, seat.park.until], ["exhausted", reset]);
});

await check("a 429 without a readable balance is a short brake too, never a wait without an end", async () => {
  const { seat, sends } = await drill({ park: null, says: BUSY, steps: [ask, {}] });
  assert.equal(seat.park, null);
  assert.ok(seat.attempts.retryAt <= NOW + 2 * MINUTE, String(seat.attempts.retryAt));
  assert.match(toOwner(sends)[0].text, /could not be read\. Waiting 1 minute/);
});
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exitCode = failed ? 1 : 0;
