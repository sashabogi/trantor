// #19194: `trantor rent` from the command to the switched-off machine, with a stand-in RunPod and a stand-in ssh.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import http from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { KEY, startRunpod } from "../lib/runpod-stand-in.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { KEYS, startVast } from "../lib/vast-stand-in.mjs";
import { eventually } from "../lib/waits.mjs";
import { endOverdue, rentKeeper } from "../../lib/rent/keeper.mjs";
import { watchScript } from "../../lib/rent/machine.mjs";
import { machineName } from "../../lib/rent/money.mjs";
import { rentRun } from "../../lib/rent/run.mjs";
import { runpod } from "../../lib/rent/runpod.mjs";

const CLI = fileURLToPath(new URL("../../bin/cli.mjs", import.meta.url));
const MIN = 60_000, HOUR = 60 * MIN;
// The command arrives as the last argument, as with the real ssh. Its home is the rented machine's.
const SSH = `#!/bin/sh
for last; do :; done
echo "$last" >> "$SSH_LOG"
HOME="$POD_HOME" exec sh -c "$last"
`;

async function world(t, { day = 5, key = KEY, vastKeys = false } = {}) {
  const cloud = await startRunpod(), market = await startVast(), hub = await startTestHub(), dir = realpathSync(mkdtempSync(join(tmpdir(), "tt-rent-")));
  t.after(async () => { await cloud.stop(); await market.stop(); await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const at = name => join(dir, name);
  for (const name of ["home/.agent-bus", "home/.runpod", "bin", "pod", "work"]) mkdirSync(at(name), { recursive: true });
  if (key) writeFileSync(at("home/.runpod/credentials.env"), `RUNPOD_API_KEY="${key}"\n`);
  if (vastKeys) {
    mkdirSync(at("home/.vast"));
    writeFileSync(at("home/.vast/credentials.env"), `VAST_API_KEY=${KEYS.primary}\nVAST_API_KEY_PRIMARY=${KEYS.primary}\nexport VAST_API_KEY_SECONDARY="${KEYS.secondary}"\n`);
  }
  writeFileSync(at("bin/ssh"), SSH);
  chmodSync(at("bin/ssh"), 0o755);
  const git = (...args) => execFileSync("git", ["-C", at("work"), "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { stdio: "pipe" });
  git("init", "-q");
  writeFileSync(at("work/scene.txt"), "a scene");
  writeFileSync(at("work/.env"), "SECRET=1");
  git("add", "scene.txt");
  git("commit", "-qm", "base");
  const post = async (path, body) => (await fetch(hub.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json();
  await post("/register", { session: "lead:alpha", project: "alpha", kind: "orch" });
  const { task: { id: card } } = await post("/task", { project: "alpha", title: "hair", by: "lead:alpha" });
  if (day) assert.ok((await post("/rentals/limit", { project: "alpha", day, note: "Yes, up to $5 a day", by: "lead:alpha" })).limit);
  const env = { ...drillEnv(), HOME: at("home"), PATH: `${at("bin")}:${process.env.PATH}`, RELAY_URL: hub.base, RELAY_PROJECT: "alpha", RELAY_AGENT: "claude-1",
    TRANTOR_NO_KEYCHAIN: "1", TRANTOR_RUNPOD_API: cloud.url, TRANTOR_VAST_API: market.url, POD_HOME: at("pod"), SSH_LOG: at("ssh.log") };
  const cli = (args, onStart = () => {}, { cwd = "work", more = {} } = {}) => new Promise(done => {
    const child = spawn(process.execPath, [CLI, "rent", ...args], { cwd: at(cwd), env: { ...env, ...more }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => (out += chunk));
    child.once("close", code => done({ code, out }));
    onStart(child);
  });
  const job = (command, more = []) => ["run", "--project", "alpha", "--card", String(card), "--gpu", "RTX 5090", "--max", "55m", ...more, "--", ...command];
  const rentals = async () => (await fetch(`${hub.base}/rentals?project=alpha`)).json();
  // As a person in a terminal: this computer knows alpha by its settings, the folder is no project.
  const elsewhere = args => cli(args, () => {}, { cwd: "elsewhere", more: { RELAY_PROJECT: "" } });
  mkdirSync(at("elsewhere"));
  writeFileSync(join(env.AGENT_BUS_DIR ?? at("home/.agent-bus"), "config.json"), JSON.stringify({ hubs: { alpha: hub.base } }));
  return { cloud: cloud.state, market: market.state, url: cloud.url, hub, post, card, at, cli, elsewhere, job, rentals };
}

test("a job runs, its files go there and come back, the machine is gone, and the hub knows the cost", { timeout: 60_000 }, async t => {
  const w = await world(t);
  const r = await w.cli(w.job(["sh", "-c", "cat scene.txt; ls -a; mkdir -p out && echo 'a picture' > out/hair.png"], ["--get", "out"]));
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /a scene/);
  assert.doesNotMatch(r.out, /\.env/, "environment files stay at home");
  assert.equal(readFileSync(w.at("work/out/hair.png"), "utf8"), "a picture\n");
  assert.equal(w.cloud.pods.size, 0);
  assert.match(r.out, /the machine is gone, this cost about \$0\.0\d/);
  const { rentals: [row], limit } = await w.rentals();
  assert.deepEqual([row.running, row.confirmed, row.why, row.by, row.machineId, limit.day], [false, true, "the job is done", "claude-1:alpha", "pod1x", 5]);
  assert.ok(row.priceHour > 1.39 && row.priceHour < 1.41, "the disk is counted too");

  const { body } = w.cloud.calls.find(call => call.method === "POST");
  assert.deepEqual([body.restarts, body.cloud, body.ports], [{ policy: "NEVER", terminateOnExit: true }, "SECURE", ["22/tcp"]]);
  const after = Date.parse(body.stopAt) - row.startedAt;
  assert.ok(after > 55 * MIN && after < 60 * MIN, `RunPod stops it itself shortly after --max (${after} ms)`);
  const everywhere = JSON.stringify(body) + r.out + readFileSync(w.at("ssh.log"), "utf8") + JSON.stringify(await w.rentals());
  assert.ok(!everywhere.includes(KEY), "the key reaches neither the machine, the hub nor the output");
});

test("over the day's limit, without a limit or without a key nothing is started, in plain words", { timeout: 60_000 }, async t => {
  const [poor, none, keyless] = await Promise.all([world(t, { day: 1 }), world(t, { day: 0 }), world(t, { key: "" })]);
  const said = await Promise.all([poor, none, keyless].map(w => w.cli(w.job(["true"]))));
  assert.match(said[0].out, /55 min on this machine can cost \$1\.28, and alpha has \$1\.00 left: the limit is \$1\.00 a day/);
  assert.match(said[1].out, /alpha has no money limit for rented machines, so nothing is rented/);
  assert.match(said[2].out, /has no RunPod key/);
  for (const [i, w] of [poor, none, keyless].entries()) {
    assert.equal(said[i].code, 1);
    assert.ok(!w.cloud.calls.some(call => call.method === "POST"));
  }
});

test("a failed job, and Ctrl-C in the middle, switch the machine off too", { timeout: 60_000 }, async t => {
  const [broken, cut] = await Promise.all([world(t), world(t)]);
  const failed = await broken.cli(broken.job(["sh", "-c", "exit 7"]));
  assert.deepEqual([failed.code, broken.cloud.pods.size], [7, 0], failed.out);
  assert.match((await broken.rentals()).rentals[0].why, /exit 7/);
  const stopped = await cut.cli(cut.job(["sh", "-c", "touch began; exec sleep 50"]), child => {
    void eventually(() => existsSync(cut.at("pod/trantor-job/began")), "the job to begin").then(() => child.kill("SIGINT"));
  });
  assert.notEqual(stopped.code, 0);
  assert.equal(cut.cloud.pods.size, 0, stopped.out);
  assert.equal((await cut.rentals()).rentals[0].why, "stopped by you");
});

test("list names foreign machines as such, and stop never touches them", { timeout: 60_000 }, async t => {
  const w = await world(t);
  const foreign = w.cloud.add("studio-3d");
  const ours = w.cloud.add(machineName({ id: "00112233aabbccdd", deadline: Date.now() + 30 * MIN, project: "alpha" }));
  const others = w.cloud.add(machineName({ id: "99112233aabbccdd", deadline: Date.now() + 30 * MIN, project: "beta" }));
  const list = await w.cli(["list"]);
  assert.match(list.out, /studio-3d .*not started by Trantor/);
  assert.equal(list.out.match(/not started by Trantor/g).length, 1);
  assert.match((await w.cli(["stop", foreign.id])).out, /was not started by Trantor/);
  const wrong = await w.cli(["stop", others.id, "--project", "alpha"]);
  assert.match(wrong.out, /is not a machine of alpha, so it is still running/);
  assert.equal(wrong.code, 1);
  const all = await w.cli(["stop", "--all"]);
  assert.match(all.out, new RegExp(`${ours.id} of alpha is switched off`));
  assert.deepEqual([...w.cloud.pods.keys()], [foreign.id, others.id]);
});

test("an id finds its project from any folder, what is not found is no success, and --all needs a project", { timeout: 60_000 }, async t => {
  const w = await world(t);
  const { rental } = await w.post("/rentals/start", { project: "alpha", by: "claude-1:alpha", card: w.card, gpu: "RTX 5090", provider: "RunPod", priceHour: 1.4, maxMs: 30 * MIN });
  w.cloud.add(machineName(rental));
  const all = await w.elsewhere(["stop", "--all"]);
  assert.match(all.out, /belongs to no project, so NOTHING WAS SWITCHED OFF/);
  assert.deepEqual([all.code, w.cloud.pods.size], [1, 1]);
  const none = await w.elsewhere(["stop", "0123456789abcdef"]);
  assert.match(none.out, /no machine 0123456789abcdef found, so NOTHING WAS SWITCHED OFF\. Looked at RunPod with the keys of this computer, and at the hub in .*alpha/);
  assert.equal(none.code, 1);
  const done = await w.elsewhere(["stop", rental.id]);
  assert.match(done.out, /of alpha is switched off/, "it says whose machine that was");
  assert.deepEqual([done.code, w.cloud.pods.size], [0, 0], done.out);
  assert.equal((await w.rentals()).rentals[0].confirmed, true, "the hub of its project was told");
  const again = await w.elsewhere(["stop", rental.id]);
  assert.match(again.out, /of alpha is already off: stopped by trantor rent stop/);
  assert.equal(again.code, 0);
  const empty = await w.cli(["stop", "--all"]);
  assert.match(empty.out, /alpha has no rented machine running at RunPod/);
  assert.equal(empty.code, 0);
});

test("on a hub that does not know rented machines the answer says to update it", { timeout: 30_000 }, async t => {
  const w = await world(t);
  const old = http.createServer((_req, res) => { res.writeHead(404, { "content-type": "application/json" }); res.end('{"error":"not found"}'); });
  await new Promise(done => old.listen(0, "127.0.0.1", done));
  t.after(() => new Promise(done => { old.close(done); old.closeAllConnections(); }));
  const said = await w.cli(["list"], () => {}, { more: { RELAY_URL: `http://127.0.0.1:${old.address().port}` } });
  assert.match(said.out, /this hub does not know rented machines yet\. Update the hub/);
  assert.equal(said.code, 1);
});

test("the services are read, a poor one refuses the start, and Vast.ai rents with the fuller account", { timeout: 60_000 }, async t => {
  const w = await world(t, { vastKeys: true, day: 20 });
  assert.match((await w.cli(["providers", "runpod"])).out, /RunPod: \$48\.20, read 0 min ago\. ready\./);
  w.cloud.balance = null;
  assert.match((await w.cli(["providers", "runpod"])).out, /RunPod: \$48\.20.*ready when it was last read, NOT CHECKED since.*the balance could not be read/, "though the prices came");
  w.cloud.balance = 0.2;
  const seen = await w.cli(["providers"]);
  assert.match(seen.out, /RunPod: \$0\.20, read 0 min ago\. NEEDS MONEY.*from \$1\.39 an hour/);
  assert.match(seen.out, /Vast\.ai: \$21\.22 \(primary \$2\.52, secondary \$18\.70\).*ready\. from \$0\.50 an hour/);
  assert.match(seen.out, /Higgsfield: no account connected.*Google Colab: no account connected.*Cerebras: for models, not a machine\. No account connected/s);
  const poor = await w.cli(w.job(["true"]));
  assert.match(poor.out, /RunPod has \$0\.20 left\. Nothing is rented/);
  assert.equal((await w.rentals()).rentals.length, 0);
  assert.ok(!w.cloud.calls.some(call => call.method === "POST"));
  w.market.credit.primary = 0.1;
  const done = await w.cli(w.job(["cat", "scene.txt"], ["--provider", "vast", "--private"]));
  assert.equal(done.code, 0, done.out);
  assert.match(done.out, /at Vast\.ai, account secondary[\s\S]*a scene/);
  assert.deepEqual([w.market.machines.size, w.market.calls.find(call => call.method === "PUT").account], [0, "secondary"]);
  const everything = JSON.stringify([await w.rentals(), await (await fetch(`${w.hub.base}/rentals/providers`)).json(), seen, poor, done]);
  for (const secret of [KEY, ...Object.values(KEYS)]) assert.ok(!everything.includes(secret));
});

test("a session asks before it rents with its own connector, and says when it is off", { timeout: 60_000 }, async t => {
  const w = await world(t), ask = ["open", "--project", "alpha", "--card", String(w.card), "--gpu", "l40s", "--max", "30m"];
  assert.match((await w.cli(ask)).out, /alpha has no credit limit/);
  assert.match((await w.cli(["limit", "alpha", "--credits", "100", "--note", "Yes, 100 credits"])).out, /Only the owner/);
  const { limit } = await w.post("/rentals/limit", { project: "alpha", credits: 100, note: "Yes, 100 credits", by: "lead:alpha" });
  assert.deepEqual([limit.day, limit.credits], [5, 100]);
  assert.match((await w.cli(["balance", "higgsfield", "1,005.9"])).out, /has 1,006 credits, entered now/);
  const open = await w.cli(ask);
  assert.match(open.out, /at most 35\.5 credits\. NOTHING IS RENTED YET/);
  const { rentals: [row] } = await w.rentals();
  assert.match((await w.cli(["close", row.id])).out, /written down as off/);
  assert.equal((await w.rentals()).rentals[0].confirmed, true);
  assert.match((await w.cli([...ask, "--provider", "colab"])).out, /no price per card/);
  assert.match((await w.cli(["balance", "runpod", "50"])).out, /is read with its key/);
  assert.equal(w.cloud.calls.length + w.market.calls.length, 0);
});

let made = 0;
const quick = { say: () => {}, out: "ignore", signMs: 20, stepMs: 10 };
function fakes(cloud, { sign = {}, run = async () => 0 } = {}) {
  const rental = { id: `00112233aabb${String(++made).padStart(4, "0")}`, project: "alpha", deadline: Date.now() + 30 * MIN }, ended = [];
  const door = { alive: async () => true, send: async () => {}, run, fetch: async () => true };
  return { ended, deps: { ...quick, signal: new AbortController().signal, provider: runpod({ key: KEY, api: cloud.url, pause: () => Promise.resolve() }), connect: () => door,
    hub: { start: async () => ({ rental }), sign: async () => ({ now: Date.now(), until: Date.now() + MIN, stop: "", ...sign }), balances: async () => {}, end: async body => { ended.push(body.why); return { rental: { cost: 0.1 } }; } } } };
}
// On a slow machine the stop can come before the job starts. The real ssh ends at once then, so this does too.
const untilAborted = ({ signal }) => new Promise(done => { if (signal.aborted) done(1); else signal.addEventListener("abort", () => done(1)); });
const wanted = { options: { gpu: "RTX 5090", disk: 40, image: "i", card: 7, maxMs: 30 * MIN, command: ["true"] }, root: "/", paths: [], get: [] };

test("the hub's stop, its earlier end, and our own --max each end the job and the machine", { timeout: 30_000 }, async t => {
  const cloud = await startRunpod();
  t.after(cloud.stop);
  const stop = fakes(cloud, { sign: { stop: "the money limit of the day is reached" }, run: untilAborted });
  const early = fakes(cloud, { sign: { until: 1, rental: { deadline: 2 } }, run: untilAborted });
  const over = fakes(cloud, { sign: { until: Date.now() + HOUR, rental: { deadline: Date.now() + HOUR } }, run: untilAborted });
  const soon = fakes(cloud, { sign: { until: Date.now() + MIN, rental: { deadline: Date.now() + HOUR } }, run: untilAborted });
  const [d, a, b, c] = await Promise.all([rentRun(wanted, soon.deps), rentRun(wanted, stop.deps), rentRun(wanted, early.deps),
    rentRun({ ...wanted, options: { ...wanted.options, maxMs: 8000 } }, over.deps)]);
  assert.deepEqual([a.why, b.why, c.why], ["the money limit of the day is reached", "the money limit of the day is reached", "its --max is over"]);
  assert.equal(d.why, "the money limit of the day is reached", "also when time is kept for the results");
  for (const r of [a, b, c, d]) assert.deepEqual([r.gone, r.exit], [true, 1]);
  assert.equal(cloud.state.pods.size, 0);
});

test("a machine whose rental the hub has lost is ended, and one odd answer does not end it", { timeout: 30_000 }, async t => {
  const cloud = await startRunpod(), said = [];
  t.after(cloud.stop);
  const gone = Object.assign(new Error("alpha has no rental x"), { status: 404 });
  const lost = fakes(cloud, { run: untilAborted });
  lost.deps.hub.sign = lost.deps.hub.end = async () => { throw gone; };
  const r = await rentRun(wanted, { ...lost.deps, say: text => said.push(text) });
  assert.match(r.why, /the hub does not know this rental any more/);
  assert.deepEqual([r.gone, cloud.state.pods.size], [true, 0]);
  assert.match(said.at(-1), /the machine is gone\. The hub does not know that/);
  const once = fakes(cloud, { sign: { until: Date.now() + 30 * MIN }, run: () => new Promise(done => setTimeout(() => done(0), 300)) }), fine = once.deps.hub.sign;
  let asked = 0;
  once.deps.hub.sign = async () => { if (++asked === 2) throw gone; return fine(); };
  const r2 = await rentRun(wanted, once.deps);
  assert.deepEqual([r2.exit, r2.why], [0, ""]);
});

test("a hub that is just starting again still hears of the end", { timeout: 30_000 }, async t => {
  const cloud = await startRunpod();
  t.after(cloud.stop);
  const f = fakes(cloud), end = f.deps.hub.end;
  let tries = 0;
  f.deps.hub.end = async body => { if (++tries < 3) throw new Error("the hub does not answer"); return end(body); };
  assert.equal((await rentRun(wanted, f.deps)).exit, 0);
  assert.deepEqual(f.ended, ["the job is done"]);
});

test("a machine that never comes up is not paid for until --max", { timeout: 30_000 }, async t => {
  const cloud = await startRunpod();
  t.after(cloud.stop);
  cloud.state.ssh = false;
  const r = await rentRun(wanted, { ...fakes(cloud).deps, bootMs: 300 });
  assert.match(r.why, /could not be reached/);
  assert.deepEqual([r.gone, r.exit, cloud.state.pods.size], [true, 1, 0]);
});

test("a lost answer to the order neither rents twice nor leaves a machine behind", { timeout: 30_000 }, async t => {
  const cloud = await startRunpod();
  t.after(cloud.stop);
  cloud.state.loseCreate = 1;
  assert.equal((await rentRun(wanted, fakes(cloud).deps)).exit, 0);
  assert.equal(new Set(cloud.state.calls.filter(c => c.method === "POST").map(c => c.headers["idempotency-key"])).size, 1);
  cloud.state.loseCreate = 99;
  const lost = await rentRun(wanted, fakes(cloud).deps);
  assert.deepEqual([lost.exit, lost.gone, cloud.state.pods.size], [1, true, 0]);
});

test("a machine that does not go is reported, and the hub is not told that it ended", { timeout: 30_000 }, async t => {
  const cloud = await startRunpod(), said = [];
  t.after(cloud.stop);
  cloud.state.keepAfterDelete = true;
  const f = fakes(cloud), r = await rentRun(wanted, { ...f.deps, say: text => said.push(text) });
  assert.deepEqual([r.gone, r.exit, f.ended], [false, 1, []]);
  assert.match(said.at(-1), /NOT CONFIRMED that the machine is gone/);
});

test("the machine ends itself without key or network: owner silent, nobody ever came, or time over", { timeout: 40_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "tt-rent-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // The script is for the rented machine, which runs Linux. The Mac's stat has other options, so there a stand-in answers.
  const tools = join(dir, "tools");
  mkdirSync(tools);
  if (process.platform === "darwin") writeFileSync(join(tools, "stat"), `#!/bin/sh\nexec /usr/bin/stat -f %Fm "$3"\n`, { mode: 0o755 });
  const watch = (name, options) => {
    const home = join(dir, name), began = Date.now();
    mkdirSync(home);
    const child = spawn("bash", ["-c", watchScript({ maxMs: 60_000, leaseMs: 3000, bootMs: 60_000, stepSeconds: 0.2, ...options })], { env: { PATH: `${tools}:${process.env.PATH}`, HOME: home }, stdio: "ignore" });
    return { touch: () => writeFileSync(join(home, ".trantor-alive"), ""), over: new Promise(done => child.once("close", code => done({ code, ms: Date.now() - began }))) };
  };
  const never = watch("never", { bootMs: 2000 }), max = watch("max", { maxMs: 7000 }), silent = watch("silent", {});
  const touching = setInterval(max.touch, 500), first = setInterval(silent.touch, 500);
  setTimeout(() => clearInterval(first), 6000);
  const [a, b, c] = await Promise.all([never.over, max.over, silent.over]);
  clearInterval(touching);
  assert.deepEqual([a.code, b.code, c.code], [0, 0, 0]);
  assert.ok(a.ms >= 1000 && a.ms < 6000, `never contacted: ${a.ms}`);
  assert.ok(b.ms >= 6000 && b.ms < 12_000, `--max holds against a living owner: ${b.ms}`);
  assert.ok(c.ms >= 7500 && c.ms < 15_000, `it lived while touched, then ended: ${c.ms}`);
});

test("another computer ends what is overdue or without an owner, and nothing else", { timeout: 30_000 }, async t => {
  const cloud = await startRunpod(), now = Date.now(), ended = [];
  t.after(cloud.stop);
  const add = (id, minutes) => cloud.state.add(machineName({ id, deadline: now + minutes * MIN, project: "alpha" }));
  const foreign = cloud.state.add("studio-3d"), late = add("aaaaaaaa", -2), orphan = add("bbbbbbbb", 30), done = add("cccccccc", 30), fine = add("dddddddd", 30), unknown = add("eeeeeeee", 30), unwanted = add("99999999", 30);
  const record = (id, more) => ({ id, project: "alpha", running: true, silentMs: 0, ...more });
  const records = [record("bbbbbbbb", { silentMs: 7 * MIN }), record("cccccccc", { running: false }), record("dddddddd"), record("99999999", { stopAsked: { by: "pat@studio", at: now } })];
  const provider = runpod({ key: KEY, api: cloud.url, pause: () => Promise.resolve() });
  const gone = await endOverdue({ provider, now: () => now, hub: { rentals: async () => records, end: async (project, body) => ended.push([project, body.id]) } });
  assert.deepEqual(gone.map(r => r.machineId), [late.id, orphan.id, done.id, unwanted.id]);
  assert.match(gone.at(-1).why, /switched off by pat@studio/);
  assert.deepEqual([...cloud.state.pods.keys()], [foreign.id, fine.id, unknown.id]);
  assert.deepEqual(ended, [["alpha", "bbbbbbbb"], ["alpha", "cccccccc"], ["alpha", "99999999"]]);
  const again = add("ffffffff", -2);
  assert.equal((await endOverdue({ provider, now: () => now, hub: { rentals: async () => { throw new Error("hub away"); }, end: async () => {} } }))[0].machineId, again.id, "also while the hub is away");
  let asked = 0;
  await rentKeeper({ providers: () => [], hub: { rentals: async () => { asked++; return []; } } })();
  assert.equal(asked, 0, "a computer without the key asks nobody");
});

test("the key goes to RunPod or to a stand-in on this computer, nowhere else", () => {
  for (const api of ["https://example.invalid", "http://127.0.0.1.example.invalid:80", "http://10.0.0.1:80"]) assert.throws(() => runpod({ key: KEY, api }), /stand-in/);
});
