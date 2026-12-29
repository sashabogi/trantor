#!/usr/bin/env node
// #17851 end to end: a real hub that checks signatures, the real runner, and a stand-in for the seat's CLI.
import { drillEnv, scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { loadOrCreate, signRequest } from "../../lib/identity.mjs";
import { killRunner, spawnRunner } from "../lib/runner-process.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

scrubIdentityEnv();
const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const HOME = mkdtempSync(join(tmpdir(), "chkdrill-"));
const BUS = join(HOME, ".agent-bus");
mkdirSync(BUS, { recursive: true });
Object.assign(process.env, { HOME, AGENT_BUS_DIR: BUS, TRANTOR_CHECKS_ROOT: HOME });
writeFileSync(join(BUS, "config.json"), JSON.stringify({ ownerIdentity: "operator", machineLabel: "fixture-host" }));
const sleep = ms => new Promise(done => setTimeout(done, ms));
let hub, owner;

async function call(identity, method, path, payload) {
  const body = payload && JSON.stringify(payload);
  const res = await fetch(hub.base + path, { method, body,
    headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
  return { status: res.status, json: await res.json() };
}

before(async () => {
  hub = await startTestHub({ dir: HOME, env: { AGENT_BUS_DIR: BUS, RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  owner = loadOrCreate("operator", "human");
  assert.equal((await call(owner, "POST", "/enroll", { name: "operator", kind: "human" })).status, 200);
});
after(async () => { await hub?.stop(); rmSync(HOME, { recursive: true, force: true }); });

// What the stand-in seat does in a turn: turn-1.sh, turn-2.sh, ... in the scenario folder. "seat" moves
// or edits the card, signed with the seat's own key.
const SEAT_TOOL = `import { sfetchJson } from ${JSON.stringify(join(ROOT, "lib/signed-fetch.mjs"))};
import { loadOrCreate } from ${JSON.stringify(join(ROOT, "lib/identity.mjs"))};
const me = process.env.RELAY_SESSION;
const payload = { by: me, ...JSON.parse(process.argv[2]) };
const res = await sfetchJson(process.env.RELAY_URL + "/task/update", { identity: loadOrCreate(me, "agent"), payload });
console.log("card update", res.status);
`;
const cli = (dir, project) => `#!/bin/sh
D=${dir}
seat() { node "$D/seat.mjs" "$1" >> "$D/seat.log" 2>&1; }
P="$HOME/.agent-bus/turn-codex-${project}.txt"
if grep -q "NEW BUS MESSAGE" "$P"; then
  n=$(($(cat "$D/n" 2>/dev/null || echo 0)+1)); echo $n > "$D/n"; cp "$P" "$D/prompt-$n"
  [ -e "$D/turn-$n.sh" ] && . "$D/turn-$n.sh"
  echo "Worked on the card and wrote down what changed, with the result of the last run attached to it."
fi
echo "tokens used: 10"
exit 0
`;

// Stands between the runner and the hub. meddle sees each request first and may hold it back or drop
// its answer after the hub has acted on it.
async function between(meddle) {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c)).on("end", async () => {
      const body = Buffer.concat(chunks);
      const what = meddle(req, body.toString());
      if (what === "hold") return;
      if (what === "busy") return res.writeHead(429, { "content-type": "application/json" }).end('{"error":"general-limit"}');
      try {
        const { host: _host, connection: _connection, "content-length": _length, ...headers } = req.headers;
        const answer = await fetch(hub.base + req.url, { method: req.method, headers, body: body.length ? body : undefined });
        const text = await answer.text();
        if (what === "drop") return req.socket.destroy();
        res.writeHead(answer.status, { "content-type": "application/json" }).end(text);
      } catch { req.socket.destroy(); }
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  return { base: `http://127.0.0.1:${server.address().port}`, stop: () => { server.closeAllConnections(); server.close(); } };
}

const GOOD = "grep -q good value && echo 1 passed";
async function scenario(project, { through = hub.base, gate = GOOD, on = true, limitMs = 60_000, turns = [], runnerEnv = {} }) {
  const s = { project, seat: `codex:${project}`, orch: `mac:${project}`, dir: join(HOME, project), handled: 0 };
  const repo = join(s.dir, "repo"), bin = join(s.dir, "bin");
  for (const d of [repo, bin]) mkdirSync(d, { recursive: true });
  const git = (...a) => execFileSync("git", ["-c", "user.name=d", "-c", "user.email=d@d", ...a], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); writeFileSync(join(repo, "value"), "none\n"); git("add", "-A"); git("commit", "-qm", "base");
  const origin = join(s.dir, "origin.git");
  git("clone", "-q", "--bare", repo, origin); git("remote", "add", "origin", origin); git("fetch", "-q", "origin");
  s.git = git;
  writeFileSync(join(s.dir, "seat.mjs"), SEAT_TOOL);
  s.id = loadOrCreate(s.orch, "agent");
  const inv = await call(owner, "POST", "/invite", { scopes: [{ project, role: "write" }], ttlSec: 600 });
  await call(s.id, "POST", "/enroll", { token: inv.json.token, name: s.orch, kind: "agent" });
  await call(s.id, "POST", "/register", { session: s.orch, project, kind: "orch" });
  if (on) assert.equal((await call(owner, "PUT", `/projects/${project}/checks`, { on: true })).status, 200);
  // Assigned to its filer, as the add tool does by default.
  s.card = (await call(s.id, "POST", "/task", { project, title: "work", assignee: s.orch, status: "todo", by: s.orch, gate })).json.task.id;
  const work = (value, extra = "") => `${extra}
echo ${value} >> value; git add value; git -c user.name=d -c user.email=d@d commit -qm "value ${value}"
seat '{"id":CARD,"status":"testing","note":"finished"}'
`;
  turns.forEach((t, i) => writeFileSync(join(s.dir, `turn-${i + 1}.sh`), work(...t).replaceAll("CARD", s.card)));
  writeFileSync(join(bin, "codex"), cli(s.dir, project));
  chmodSync(join(bin, "codex"), 0o755);
  const env = drillEnv({ HOME, AGENT_BUS_DIR: BUS, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: through, RELAY_AGENT: "codex",
    RELAY_PROJECT: project, RELAY_HOST_ID: "fixture-host", TRANTOR_NO_DESKTOP_NOTIFY: "1", TRANTOR_RETRY_MS: "1200",
    TRANTOR_CHECK_LIMIT_MS: String(limitMs), TRANTOR_CHECKS_ROOT: HOME, CREW_KICKOFF: "say hi and end your turn", ...runnerEnv });
  s.start = () => {
    s.runner = spawnRunner(["bin/crew-runner.mjs", "codex", repo], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env });
    for (const out of [s.runner.stdout, s.runner.stderr]) out.on("data", d => { s.out = ((s.out || "") + d).slice(-20_000); });
  };
  s.say = (text, more = {}) => call(s.id, "POST", "/send", { from: s.orch, to: s.seat, project, text, ...more });
  s.contract = () => s.say(`contract: #${s.card} make value good`, { kind: "contract" });
  s.task = async () => (await call(s.id, "GET", `/card?project=${project}&id=${s.card}`)).json.task;
  s.heard = async () => {
    const { status, json } = await call(s.id, "GET", `/inbox?session=${encodeURIComponent(s.orch)}&since=0&peek=1`);
    if (!json.messages) throw new Error(`inbox: ${status} ${JSON.stringify(json)}`);
    return json.messages.filter(m => m.from === s.seat && m.to === s.orch);
  };
  s.turns = () => Number(existsSync(join(s.dir, "n")) && readFileSync(join(s.dir, "n"), "utf8"));
  s.prompt = n => readFileSync(join(s.dir, `prompt-${n}`), "utf8");
  s.until = async (what, probe, { ms = 60_000, every = 150 } = {}) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(every)) { const v = await probe(); if (v) return v; }
    throw new Error(`${project}: no ${what}\n${s.out}`);
  };
  // The one message, and that no second one follows.
  s.only = async () => {
    // This session has the hub's limit of calls a minute too.
    await s.until("message", async () => (await s.heard()).length, { every: 700 });
    await sleep(1500);
    const all = await s.heard();
    assert.equal(all.length, 1, JSON.stringify(all.map(m => m.text)));
    return all[0];
  };
  s.stop = () => killRunner(s.runner);
  s.start();
  await s.until("parked runner", () => /parked . long-polling/.test(s.out || ""));
  return s;
}
const processes = text => spawnSync("ps", ["axww", "-o", "command="], { encoding: "utf8" }).stdout.split("\n")
  .filter(l => l.includes(text));
const leftovers = () => readdirSync(HOME).filter(n => n.startsWith("trantor-checks-")).flatMap(n => readdirSync(join(HOME, n)));

test("red, then fixed by the same seat with nobody sending a message (G1, G4, G5, red at base)", async () => {
  const s = await scenario("fixed", { turns: [
    ["bad", `echo later > unfinished.txt; mkdir -p test; echo 1 > test/t.mjs; git add test
seat '{"id":CARD,"gate":"true"}'`],
    ["good"]] });
  try {
    const { json } = await s.contract();
    const m = await s.only();
    assert.match(m.text, /^✅ done on codex:fixed .*checks passed at [0-9a-f]{7}, exit 0 \(1 passed\)/);
    assert.match(m.text, /Not in the commit, so not checked: .*unfinished\.txt/);
    assert.match(m.text, /also changed files the check is made of: test\/t\.mjs/);
    assert.equal(m.re, json.id, "it answers the contract");
    assert.equal(s.turns(), 2);
    assert.match(s.prompt(2), /round 1 of 3/);
    assert.match(s.prompt(2), /Before this work the check failed too/);
    for (const n of [1, 2]) assert.match(s.prompt(n), /do not send a separate message that you are finished/);
    const t = await s.task();
    assert.equal(t.status, "testing");
    assert.match(readFileSync(join(s.dir, "seat.log"), "utf8"), /^card update 403/, "the seat tried to change its own check");
    assert.match(t.gate, /grep -q good/);
    assert.deepEqual(t.log.filter(e => /^checks/.test(e.text)).map(e => e.text.split(" at ")[0]), ["checks failed", "checks passed"]);
    assert.deepEqual(leftovers(), []);
  } finally { await s.stop(); }
});

test("#17871: the second card of a seat does not answer for test files of the first", async () => {
  const adds = name => `mkdir -p test; echo 1 > test/${name}; git add test`;
  const s = await scenario("second", { turns: [["good", adds("early.mjs")]] });
  try {
    await s.contract();
    assert.match((await s.only()).text, /made of: test\/early\.mjs/);
    const { json } = await call(s.id, "POST", "/task", { project: "second", title: "more", assignee: s.orch, status: "todo", by: s.orch, gate: GOOD });
    const first = s.card;
    s.card = json.task.id;
    writeFileSync(join(s.dir, "turn-2.sh"), readFileSync(join(s.dir, "turn-1.sh"), "utf8")
      .replaceAll("early.mjs", "late.mjs").replaceAll(`"id":${first},`, `"id":${s.card},`));
    // This drill starts independent work while the first card is still testing.
    // Its unmerged commit requires an explicit base; preserve the file-scope assertion.
    await s.say(`contract: #${s.card} make value good\nbase: ${s.git("rev-parse", "origin/main")}`, { kind: "contract" });
    const second = await eventually(async () => (await s.heard())[1], "the result of the second card");
    assert.match(second.text, /checks passed/);
    assert.match(second.text, /made of: test\/late\.mjs, value\./);
  } finally { await s.stop(); }
});

test("three reds: exactly one message, the card is in failed and the seat stays quiet", async () => {
  const s = await scenario("reds", { turns: [["bad"], ["worse"], ["awful"], ["good"]] });
  try {
    // A card-only base starts the contract, but must not reset the subsequent repair.
    await call(s.id, "POST", "/task/update", { id: s.card, by: s.orch,
      note: `base: ${s.git("rev-parse", "origin/main")}` });
    await s.contract();
    const m = await s.only();
    assert.match(m.text, /failed 3 times[\s\S]*1\. \w{7} exit 1[\s\S]*2\. \w{7} exit 1[\s\S]*3\. \w{7} exit 1/);
    assert.equal(s.turns(), 3);
    assert.match(s.git("log", "--format=%s", "seat/codex"), /^value awful\nvalue worse\nvalue bad\n/);
    assert.equal((await s.task()).status, "failed");
    const { counts } = (await call(owner, "GET", "/projects/reds/checks")).json;
    assert.deepEqual(counts, { rounds: 3, firstGreen: 0, fixed: 0, gaveUp: 1, notSeat: 0 });
  } finally { await s.stop(); }
});

test("a check that hangs is stopped with everything it started, and is not the seat's failure (G3, G8)", async () => {
  const tag = `hang-${process.pid}`;
  const s = await scenario("hang", { limitMs: 3000, turns: [["good"]],
    gate: `node -e 'setInterval(()=>{},1000)//${tag}' & node -e 'setInterval(()=>{},1000)//${tag}'` });
  try {
    await s.contract();
    const m = await s.only();
    assert.match(m.text, /say nothing about the work: the check did not finish in 3 seconds/);
    assert.deepEqual(processes(tag), []);
    assert.deepEqual(leftovers(), []);
    assert.equal(s.turns(), 1);
    assert.equal((await s.task()).status, "testing");
  } finally { await s.stop(); }
});

test("the runner is killed in the middle of a check and started again (G6, G8)", async () => {
  const tag = `mid-${process.pid}`, flag = join(HOME, "go");
  const s = await scenario("killed", { turns: [["bad"], ["good"]],
    gate: `test -e ${flag} || node -e 'setInterval(()=>{},1000)//${tag}'; grep -q good value` });
  try {
    await s.contract();
    await s.until("running check", () => processes(tag).some(l => l.startsWith("node")));
    s.runner.kill("SIGKILL");
    await s.until("stopped check", () => !processes(tag).length);
    assert.deepEqual(await s.heard(), []);
    writeFileSync(flag, "");
    // The main line moves on meanwhile. A repair must stay on the seat's own commits.
    s.git("commit", "-q", "--allow-empty", "-m", "elsewhere"); s.git("push", "-q", "origin", "main");
    s.start();
    const m = await s.only();
    assert.match(m.text, /checks passed/);
    assert.equal(s.turns(), 2, "one repair, and the finished turn was not repeated");
    assert.match(s.git("log", "--format=%s", "seat/codex"), /^value good\nvalue bad\n/);
    assert.match(s.prompt(2), /round 1 of 3/);
    assert.deepEqual(leftovers(), []);
  } finally { await s.stop(); }
});

test("a message from the assigner stops the check, goes first and uses no round", async () => {
  const tag = `busy-${process.pid}`, flag = join(HOME, "free");
  const s = await scenario("busy", { turns: [["bad"], ["good"]],
    gate: `test -e ${flag} || node -e 'setInterval(()=>{},1000)//${tag}'; grep -q good value` });
  try {
    await s.contract();
    await s.until("running check", () => processes(tag).some(l => l.startsWith("node")));
    writeFileSync(flag, "");
    await s.say(`#${s.card}: write good, not bad`);
    const m = await s.only();
    assert.match(m.text, /checks passed/);
    assert.match(s.prompt(2), /write good, not bad/);
    assert.equal((await s.task()).log.some(e => /round/.test(e.text)), false);
  } finally { await s.stop(); }
});

test("killed right after the turn, before its messages are let go: nothing is lost and nothing is repeated", async () => {
  let armed = false, held = false;
  // The runner checks exact replies at the clean boundary, before it writes the empty queue.
  const link = await between(req => armed && !held && req.url.startsWith("/recent?") && (held = true) ? "hold" : "");
  const s = await scenario("window", { through: link.base, turns: [["good"], ["again"]] });
  try {
    armed = true;
    await s.contract();
    await s.until("end of turn", () => held);
    s.runner.kill("SIGKILL");
    s.start();
    const m = await s.only();
    assert.match(m.text, /checks passed/);
    assert.equal(s.turns(), 1);
  } finally { await s.stop(); link.stop(); }
});

test("the hub took the result but its answer got lost: the assigner has it once", async () => {
  let drops = 0;
  const link = await between((req, body) => (req.url === "/send" && /checks passed/.test(body) && drops++ < 1 ? "drop" : ""));
  const s = await scenario("lost", { through: link.base, turns: [["good"]] });
  try {
    await s.contract();
    await s.until("second try", () => drops > 1);
    assert.match((await s.only()).text, /checks passed/);
  } finally { await s.stop(); link.stop(); }
});

test("a hub that turns calls away for a while still gets the result, once", async () => {
  let turnedAway = 0;
  const link = await between((req, body) => (/checks (passed|failed)/.test(body) && turnedAway < 2 && ++turnedAway ? "busy" : ""));
  const s = await scenario("limit", { through: link.base, turns: [["good"]] });
  try {
    await s.contract();
    assert.match((await s.only()).text, /checks passed/);
    assert.equal(turnedAway, 2);
    assert.equal((await s.task()).log.filter(e => /^checks/.test(e.text)).length, 1);
  } finally { await s.stop(); link.stop(); }
});

test("killed during the repair, back after the card went stale: the repair goes on", async () => {
  const s = await scenario("away", { turns: [["bad"], ["never", "sleep 15; exit 1"], ["good"]] });
  try {
    await s.contract();
    await s.until("repair", () => s.turns() === 2);
    s.runner.kill("SIGKILL");
    const swept = await call(owner, "POST", "/sweep", { project: "away", olderMs: 0, by: "operator" });
    assert.equal(swept.json.swept, 1);
    assert.equal((await s.task()).status, "stale");
    s.start();
    assert.match((await s.only()).text, /checks passed/);
    assert.equal(s.turns(), 3);
    assert.match(s.prompt(3), /round 1 of 3/);
  } finally { await s.stop(); }
});

// The killed runner's turn shell ends its turn by itself. The next runner of the seat reads the same
// cut marker, so one written then would cut a turn that has only just started.
test("#18244: the turn a killed runner leaves behind is ended without marking a turn as cut", async () => {
  const tag = `orphan-${process.pid}`;
  const s = await scenario("orphan", { turns: [["never", `node -e 'setInterval(()=>{},1000)//${tag}'`]] });
  try {
    await s.contract();
    await s.until("running turn", () => processes(tag).some(l => l.startsWith("node")));
    s.runner.kill("SIGKILL");
    await s.until("ended turn", () => !processes(tag).length);
    assert.equal(existsSync(join(BUS, "turncut-codex-orphan")), false);
  } finally { await s.stop(); }
});

test("a runner started as orchestrator may choose checks, a runner started as seat may not", async () => {
  const s = await scenario("roles", { runnerEnv: { RUNNER_SESSION: "codex-orch:roles" } });
  const t = await scenario("seated", {});
  try {
    const change = (name, x) => call(loadOrCreate(name, "agent"), "POST", "/task/update", { id: x.card, gate: "npm test", by: name });
    assert.equal((await change("codex-orch:roles", s)).status, 200);
    assert.equal((await change("codex:seated", t)).status, 403);
  } finally { await s.stop(); await t.stop(); }
});

test("switched off, the message is the one of today and nothing is checked (G10)", async () => {
  const s = await scenario("off", { on: false, turns: [["bad"]] });
  try {
    await s.contract();
    const m = await s.only();
    assert.match(m.text, new RegExp('^✅ done on codex:off \\(exit 0, \\d+s\\) · asked: "#' + s.card
      + ' make value good" · check the board card and the files for what changed$'));
    const t = await s.task();
    assert.equal(t.status, "testing");
    assert.equal(t.log.some(e => /^checks/.test(e.text)), false);
    assert.doesNotMatch(s.prompt(1), /do not send a separate message/);
    assert.equal(existsSync(join(BUS, "seat-checks", "codex-off.json")), false);
  } finally { await s.stop(); }
});
