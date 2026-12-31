#!/usr/bin/env node
// #18253: a job on the other machine: what is copied, installed, printed and brought back, and when it stays here.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { runWorld } from "../lib/run-world.mjs";

const sh = text => ["--", "sh", "-c", text];

test("the present files travel, what is deleted here goes there, the copy goes when the job is over", async t => {
  const world = runWorld(t);
  for (const path of ["a/one.txt", "a/deep/two.txt", "bin/tool.sh", ".env", "swap"]) world.put(`project/${path}`, path);
  world.put("project/bin/tool.sh", "#!/bin/sh\necho tool ran\n", 0o755);
  world.put("project/ignored.txt", "secret");
  symlinkSync("missing", world.at("project/dangling"));
  world.git("add", "a");
  const first = await world.run(sh("mkdir -p node_modules/x a/deep/cache && echo made > node_modules/x/i.js && echo c > a/deep/cache/c && ./bin/tool.sh"));
  assert.equal(first.code, 0, first.err);
  assert.equal(first.out, "tool ran\n");
  assert.match(first.err, /^trantor run: running on Build box$/m);
  // #19113 fault 8: without --get the copy stays for the sweep (a day of no use removes it).
  assert.ok(existsSync(world.tree()), "without --get the copy stays");
  assert.ok(world.has("there/.agent-bus/runs"), "the runs folder stays");

  world.put("project/a/one.txt", "A/ONE.TXT");
  for (const path of ["a/deep/two.txt", "bin", "dangling", "swap"]) rmSync(world.at("project", path), { recursive: true });
  world.put("project/swap/inner.txt", "now a folder");
  world.put("project/dangling", "now a file");
  // The second run syncs the project anew on the same copy; what the first job made is still there.
  const second = await world.run(sh("cat a/one.txt swap/inner.txt dangling && { test -e node_modules/x/i.js && echo kept; }"));
  assert.equal(second.code, 0, second.err);
  assert.equal(second.out, "A/ONE.TXTnow a foldernow a filekept\n", second.out);
  // Deletions travel because the copy is reconciled with the present project files each run.
  const freshTree = join(world.folder(), "tree");
  assert.equal(existsSync(join(freshTree, "a/deep/two.txt")), false);
  assert.equal(existsSync(join(freshTree, "bin")), false);
  assert.ok(existsSync(freshTree), "the second copy stays too (no --get)");
});

test("a deletion never follows a link the job put in the place of a folder", async t => {
  const world = runWorld(t);
  world.put("project/data/keep.txt", "x");
  world.put("outside/keep.txt", "not ours");
  await world.run(sh(`rm -r data && ln -s '${world.at("outside")}' data`));
  rmSync(world.at("project/data"), { recursive: true });
  assert.equal((await world.run(sh("true"))).code, 0);
  assert.equal(world.read("outside/keep.txt"), "not ours");
});

test("the command's exit code, both output streams and its folder", async t => {
  const world = runWorld(t);
  world.put("project/sub/x.txt", "");
  const got = await world.run(sh("pwd; echo oops >&2; exit 7"), { cwd: "project/sub" });
  assert.equal(got.code, 7);
  assert.match(got.out, /\/tree\/sub\n$/);
  assert.match(got.err, /^oops$/m);
  assert.doesNotMatch(got.out + got.err, /welcome/);
  assert.equal((await world.run(["--", "no-such-command"])).code, 127);
  const killed = await world.run(sh("kill -9 $$"));
  assert.equal(killed.code, 137);
});

test("results come back after success and after failure, but never an old one after a failure", async t => {
  const world = runWorld(t);
  world.put("project/keep.txt", "");
  const good = await world.run(["--get", "out dir", "--get", "one.txt", ...sh("mkdir -p 'out dir/n' && echo 1 > 'out dir/n/a' && echo 2 > one.txt && ln -s /etc/hosts 'out dir/bad'")]);
  assert.equal(good.code, 0, good.err);
  assert.deepEqual([world.read("project/out dir/n/a"), world.read("project/one.txt")], ["1\n", "2\n"]);
  assert.equal(world.has("project/out dir/bad"), false);
  for (const path of ["out dir", "one.txt"]) rmSync(world.at("project", path), { recursive: true });
  const bad = await world.run(["--json", "--get", "one.txt", "--get", "report.txt", ...sh("echo why > report.txt; exit 3")]);
  assert.equal(bad.code, 3);
  assert.equal(world.read("project/report.txt"), "why\n");
  assert.equal(world.has("project/one.txt"), false, "the one of the run before");
  const answer = JSON.parse(bad.out);
  assert.deepEqual([answer.ok, answer.exitCode, answer.machine, answer.got, answer.missing], [false, 3, "buildbox", ["report.txt"], ["one.txt"]]);
  const none = await world.run(["--get", "nothing", ...sh("true")]);
  assert.equal(none.code, 1);
  assert.match(none.err, /--get found nothing at nothing/);
  const outside = await world.run(["--get", "../x", ...sh("touch ran")]);
  assert.equal(outside.code, 2);
  assert.match(outside.err, /outside the project/);
});

test("--env passes a value by its name, on no command line and in no output", async t => {
  const world = runWorld(t), secret = "value-nobody-may-see";
  const got = await world.run(["--env", "SECRET_FOR_JOB", ...sh('printf %s "$SECRET_FOR_JOB" | wc -c')], { extra: { SECRET_FOR_JOB: secret } });
  assert.equal(got.out.trim(), String(secret.length), got.err);
  assert.equal((await world.run(sh('printf %s "$SECRET_FOR_JOB" | wc -c'), { extra: { SECRET_FOR_JOB: secret } })).out.trim(), "0");
  assert.doesNotMatch(got.err + world.read("ssh.log"), new RegExp(secret));
});

test("packages install on the first run and again when the lockfile changes; a failed install stops the job", async t => {
  const world = runWorld(t);
  world.put("bin/npm", `#!/bin/sh\necho "$@" >> '${world.at("npm.log")}'\n[ -f '${world.at("npm-fails")}' ] && { echo "no such package"; exit 9; }\nmkdir -p node_modules\n`, 0o755);
  world.put("project/package.json", "{}");
  world.put("project/package-lock.json", "{}");
  const installs = () => world.read("npm.log").trim().split("\n");
  const first = await world.run(sh("ls -d node_modules"));
  assert.equal(first.out, "node_modules\n", first.err);
  assert.match(first.err, /installing packages with npm ci \(first run\)/);
  // The copy stays when no --get was named, so an unchanged lockfile does not reinstall.
  const second = await world.run(sh("true"));
  assert.doesNotMatch(second.err, /installing packages/);
  assert.deepEqual(installs(), ["ci"]);
  world.put("project/package-lock.json", '{"new":1}');
  world.put("npm-fails", "");
  const failed = await world.run(sh("echo ran"));
  assert.equal(failed.code, 9);
  assert.equal(failed.out, "");
  assert.match(failed.err, /no such package[\s\S]*installing packages failed with exit code 9, so the command did not run/);
  rmSync(world.at("npm-fails"));
  assert.match((await world.run(sh("true"))).err, /installing packages/);
  assert.equal(installs().length, 3);
});

test("a copy that fails on the keeper's machine gives the slot back and the next machine takes the job", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t, { config: { machines: { buildbox: { name: "Build box", ssh: "buildbox" }, loft: { name: "Loft box", ssh: "loft" } } } });
  world.put("project/f.txt", "");
  // A second home for loft, and a machine self that knows which home it is in.
  const GB = 1024 ** 3;
  world.put("loft/.agent-bus/config.json", JSON.stringify({ machineLabel: "loft", heavyGateSlots: 4 }));
  world.put("self-loft.json", `${JSON.stringify({ ok: true, machine: "loft", health: { machine: "loft", memTotal: 16 * GB, memPressurePct: 50 } })}\n`);
  world.put("bin/trantor", `#!/bin/sh
case "$HOME" in
  *"/loft") cat '${world.at("self-loft.json")}';;
  *"${world.at("there")}") cat '${world.at("self.json")}';;
  *) cat '${world.at("self-here.json")}';;
esac
`, 0o755);
  // The SSH route to buildbox dies at the first copy (the runner ship), after a healthy look.
  world.put("bin/ssh", `#!${process.execPath}
const { spawn } = require("node:child_process"), fs = require("node:fs");
const world = ${JSON.stringify(world.dir)}, args = process.argv.slice(2);
while (args[0]?.startsWith("-")) args.splice(0, args[0] === "-o" ? 2 : 1);
const [host, ...command] = args;
fs.appendFileSync(world + "/ssh.log", process.pid + " " + process.argv.slice(2).join(" ") + "\\n");
if (host === "buildbox" && command.join(" ").includes("rsync --server")) {
  console.error("ssh: connection reset by peer");
  process.exit(255);
}
if (host === "attic" || fs.existsSync(world + "/down")) { console.error("ssh: connect to host " + host + " port 22: Connection refused"); process.exit(255); }
const home = host === "loft" ? world + "/loft" : world + "/there";
const env = { ...process.env, HOME: home, SHELL: world + "/bin/login" };
for (const name of ["AGENT_BUS_DIR", "RELAY_DATA_DIR", "TRANTOR_RUN_MARKS", "SECRET_FOR_JOB"]) delete env[name];
const child = spawn("/bin/sh", ["-c", command.join(" ")], { cwd: env.HOME, env, detached: true, stdio: ["pipe", "pipe", "pipe"] });
process.stdin.pipe(child.stdin); child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
child.stdin.on("error", () => {});
child.on("close", code => { process.exitCode = code ?? 255; process.stdin.destroy(); });
`, 0o755);
  const seen = [], reports = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      seen.push([req.method, req.url, body]);
      const json = obj => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/enroll") return json({ ok: true });
      if (req.url === "/machines/place/report") { reports.push(JSON.parse(body || "{}")); return json({ ok: true }); }
      if (req.url === "/health") return json({ ok: true, keeperMode: "on" });
      if (req.url !== "/machines/place") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not found" })); }
      const asked = JSON.parse(body || "{}");
      const exclude = new Set(asked.exclude || []);
      const machine = ["buildbox", "loft"].find(one => !exclude.has(one));
      const row = name => ({ machine: name, state: "free", reason: "", loadPct: 10, memPct: 20, swapPct: 0, diskFreePct: 80, cores: 8, platform: "linux", slots: 4, taken: 0, left: 4 });
      return json({ ts: 1, project: "demo", kind: "run", count: 1, needs: {}, none: !machine, reservationMs: 600000,
        placements: machine ? [{ machine, state: "free", reason: "", reservation: { id: `r-${machine}`, expiresMs: Date.now() + 600000 } }] : [],
        machines: [row("buildbox"), row("loft")] });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const extra = { RELAY_URL: `http://127.0.0.1:${server.address().port}` };

  const got = await world.run(sh("echo ran"), { extra });
  assert.equal(got.code, 0, got.err);
  assert.match(got.err, /running on Loft box/);
  assert.equal(got.out, "ran\n");
  const placeCalls = seen.filter(([m, u]) => m === "POST" && u === "/machines/place");
  assert.equal(placeCalls.length, 2, "the failed copy asked the keeper again at once");
  assert.deepEqual(JSON.parse(placeCalls[1][2]).exclude, ["buildbox"]);
  assert.ok(reports.some(report => report.id === "r-buildbox" && report.failed === true), "the failed try gave its slot back, not held for the TTL");
  assert.ok(reports.some(report => report.id === "r-loft" && !report.failed), "the winning machine reported in");
});

test("a job stays here with one line why, unless the machine was named", async t => {
  const world = runWorld(t);
  world.put("project/f", "");
  const place = async (args = []) => { const got = await world.run([...args, ...sh("pwd")]); return { ...got, here: got.out.trim() === world.at("project") }; };
  world.put("down", "");
  const down = await place();
  assert.ok(down.here && down.code === 0, down.err);
  assert.match(down.err, /^trantor run: running on this machine: Build box cannot be used: .*Connection refused$/m);
  const named = await place(["--machine", "buildbox"]);
  assert.deepEqual([named.code, named.out], [1, ""]);
  assert.match(named.err, /Build box cannot be used/);
  rmSync(world.at("down"));
  assert.ok((await place(["--machine", "here"])).here);
  assert.match((await place(["--machine", "attic"])).err, /attic is not an added machine/);

  const low = runWorld(t, { freePct: 5 });
  low.put("project/f", "");
  const little = await low.run(["--json", ...sh("true")]);
  assert.match(little.err, /Build box has 819 MB of memory free, less than the 2048 MB in runMinFreeMb/);
  assert.deepEqual([JSON.parse(little.out).machine, /819 MB/.test(JSON.parse(little.out).fallbackReason)], ["laptop", true]);
  assert.match((await low.run(["--machine", "buildbox", ...sh("pwd")])).out, /\/tree\n$/);

  const small = runWorld(t, { freePct: 5, config: { runMinFreeMb: 500 } });
  small.put("project/f", "");
  assert.match((await small.run(sh("pwd"))).out, /\/tree\n$/);
  const none = runWorld(t, { config: { seatMachine: "" } });
  assert.match((await none.run(sh("true"))).err, /running on this machine: no default machine is set/);
});

test("folders without use go on their schedule, and only ours", async t => {
  const world = runWorld(t), hour = 60 * 60_000;
  world.put("project/f", "");
  await world.run(sh("true"));
  const put = (name, usedAt) => {
    mkdirSync(join(world.runs, name, "tree"), { recursive: true });
    if (usedAt) writeFileSync(join(world.runs, name, ".trantor-run.json"), JSON.stringify({ trantorRun: 1, usedAt }));
  };
  put("aged-000000000000", Date.now() - 15 * 24 * hour);
  put("old-000000000000", Date.now() - 25 * hour);
  put("recent-000000000000", Date.now() - 20 * hour);
  put("unmarked");
  utimesSync(join(world.runs, "unmarked"), 1, 1);
  mkdirSync(world.at("outside"));
  writeFileSync(world.at("outside/.trantor-run.json"), JSON.stringify({ trantorRun: 1, usedAt: 1 }));
  symlinkSync(world.at("outside"), join(world.runs, "link"));
  const names = ["aged-000000000000", "old-000000000000", "recent-000000000000", "unmarked", "link"];
  const left = () => names.filter(name => existsSync(join(world.runs, name)));
  // The pre-keeper sweep keeps two weeks, like it always did: only the aged folder goes.
  assert.equal((await world.run(sh("true"))).code, 0);
  assert.deepEqual(left(), ["old-000000000000", "recent-000000000000", "unmarked", "link"]);
  // A keeper-placed run sweeps after a day (the keepMs it passes): the 25-hour folder goes too.
  const { removeOld } = await import("../../lib/run/folder.mjs");
  await removeOld(world.runs, Date.now(), 24 * hour);
  assert.deepEqual(left(), ["recent-000000000000", "unmarked", "link"]);
  assert.ok(world.has("outside/.trantor-run.json"));
});

// #19113 (the #19280 redesign): --wait is the keeper's flag. A hub that is not choosing never
// knew it: the CLI of 0.18.304 answers "unknown flag '--wait'" and exits 2, and off keeps those
// words (the allbusy row of the side-by-side table).
test("--wait is unknown unless the keeper is on", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t);
  world.put("project/f.txt", "");
  const server = createServer((req, res) => {
    const json = obj => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    json(req.url === "/health" ? { ok: true, keeperMode: readFileSync(world.at("mode"), "utf8").trim() || "off" } : { ok: true });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const extra = { RELAY_URL: `http://127.0.0.1:${server.address().port}` };
  // The answered mode is cached for a minute (#19284 finding 2): each flip below pretends the
  // hub changed its stated mode, so the cache goes with it, as that much time passing.
  const clearModeCache = () => rmSync(world.at("here/.agent-bus/keeper-mode.json"), { force: true });

  world.put("mode", "off");
  const off = await world.run(["--wait", "0s", ...sh("echo no")], { extra });
  assert.equal(off.code, 2, off.err);
  assert.match(off.err, /unknown flag '--wait'/);
  assert.equal(off.out, "");

  world.put("mode", "advise");
  clearModeCache();
  const advise = await world.run(["--wait", "0s", ...sh("echo no")], { extra });
  assert.equal(advise.code, 2, advise.err);
  assert.match(advise.err, /unknown flag '--wait'/);

  world.put("mode", "on");
  clearModeCache();
  const on = await world.run(["--wait", "0s", ...sh("echo yes")], { extra });
  assert.equal(on.code, 0, on.err);
  assert.equal(on.out, "yes\n");
});

// #19113: the keeper chooses where a run goes. A stub hub answers /machines/place: a placement is
// verified and used (and reported in), "none" is said in one line, an old hub (404) and a hub that
// went away mean today's behaviour.
test("the keeper chooses: placement used and reported, none said in one line, old hub falls back", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t);
  world.put("project/f.txt", "");
  const seen = [];
  const mode = () => { try { return readFileSync(world.at("mode"), "utf8").trim(); } catch { return "place"; } };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      seen.push([req.method, req.url, body]);
      const json = obj => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/enroll" || req.url === "/machines/place/report") return json({ ok: true });
      if (req.url === "/health") {
        // An old hub has no /health answer at all; a keeper hub states the mode (#19280 redesign).
        if (mode() === "oldhub") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not found" })); }
        return json({ ok: true, keeperMode: "on" });
      }
      if (req.url !== "/machines/place") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not found" })); }
      if (mode() === "oldhub") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not found" })); }
      if (mode() === "none") {
        return json({ ts: 1, project: "demo", kind: "run", count: 1, needs: {},
          placements: [], none: true, reservationMs: 600000,
          machines: [{ machine: "buildbox", state: "full", reason: "disk 4.2% free, under the 5% floor", loadPct: 10, memPct: 20, swapPct: 0, diskFreePct: 4, cores: 8, platform: "linux", slots: 0, taken: 0, left: 0 }] });
      }
      if (mode() === "away") {
        return json({ ts: 1, project: "demo", kind: "run", count: 1, needs: {},
          placements: [], none: true, reservationMs: 600000,
          machines: [{ machine: "buildbox", state: "away", reason: "no heartbeat for 3700s", loadPct: null, memPct: null, swapPct: null, diskFreePct: null, cores: 8, platform: "linux", slots: 0, taken: 0, left: 0 }] });
      }
      return json({ ts: 1, project: "demo", kind: "run", count: 1, needs: {},
        placements: [{ machine: "buildbox", state: "free", reason: "", reservation: { id: "r1", expiresMs: Date.now() + 600000 } }],
        none: false, reservationMs: 600000,
        machines: [{ machine: "buildbox", state: "free", reason: "", loadPct: 10, memPct: 20, swapPct: 0, diskFreePct: 80, cores: 8, platform: "linux", slots: 4, taken: 0, left: 4 }] });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const hub = `http://127.0.0.1:${server.address().port}`;
  const extra = { RELAY_URL: hub };

  // The placement the keeper gave is used, and the job reports in.
  const placed = await world.run(sh("echo ran"), { extra });
  assert.equal(placed.code, 0, placed.err);
  assert.match(placed.err, /running on Build box/);
  const placeCalls = seen.filter(([m, u]) => m === "POST" && u === "/machines/place");
  assert.ok(placeCalls.length >= 1, "the hub was asked");
  assert.match(placeCalls[0][2], /"kind":"run"/);
  await new Promise(done => setImmediate(done));
  const reports = seen.filter(([m, u]) => m === "POST" && u === "/machines/place/report");
  assert.ok(reports.some(([, , body]) => body.includes("r1")), "the job reported its reservation in");

  // Nothing free: one line with the reasons, nothing started, --wait 0s refuses at once.
  world.put("mode", "none");
  const none = await world.run(["--wait", "0s", ...sh("echo nope")], { extra });
  assert.equal(none.code, 1);
  assert.match(none.err, /no machine is free: buildbox full \(disk 4\.2% free/);
  assert.match(none.err, /nothing was started/);
  assert.doesNotMatch(none.out, /nope/);

  // An old hub (404 on /machines/place) means today's behaviour: the default machine.
  world.put("mode", "oldhub");
  const old = await world.run(sh("echo legacy"), { extra });
  assert.equal(old.code, 0, old.err);
  assert.equal(old.out, "legacy\n");
  assert.match(old.err, /running on Build box/);

  // The keeper knows nothing (no fresh beat anywhere): today's rules, said in one line.
  world.put("mode", "away");
  const away = await world.run(["--wait", "0s", ...sh("echo fallback")], { extra });
  assert.equal(away.code, 0, away.err);
  assert.equal(away.out, "fallback\n");
  assert.match(away.err, /no fresh machine heartbeat/i);
});

// #19113, the orchestrator's read of a31f1eb2: a machine that fails the client's own look() is
// offered again at every poll, and each failed try eats a reservation slot for 10 minutes. Now the
// failure is given back at once and the keeper is asked again immediately with the machines already
// tried — a refusal takes the next machine.
test("a machine the keeper offers that fails the look is given back and the next machine takes the job", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t, { config: { machines: { buildbox: { name: "Build box", ssh: "buildbox" }, attic: { name: "Attic box", ssh: "attic" } } } });
  world.put("project/f.txt", "");
  const seen = [], reports = [];
  const mode = () => { try { return readFileSync(world.at("mode"), "utf8").trim(); } catch { return "next"; } };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      seen.push([req.method, req.url, body]);
      const json = obj => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/enroll") return json({ ok: true });
      if (req.url === "/machines/place/report") { reports.push(JSON.parse(body || "{}")); return json({ ok: true }); }
      if (req.url === "/health") return json({ ok: true, keeperMode: "on" });
      if (req.url !== "/machines/place") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not found" })); }
      const asked = JSON.parse(body || "{}");
      const row = machine => ({ machine, state: "free", reason: "", loadPct: 10, memPct: 20, swapPct: 0, diskFreePct: 80, cores: 8, platform: "linux", slots: 4, taken: 0, left: 4 });
      if (mode() === "stuck") {
        // An old hub keeps offering the broken machine no matter what.
        return json({ ts: 1, project: "demo", kind: "run", count: 1, needs: {}, none: false, reservationMs: 600000,
          placements: [{ machine: "attic", state: "free", reason: "", reservation: { id: `r${seen.length}`, expiresMs: Date.now() + 600000 } }],
          machines: [row("attic")] });
      }
      const exclude = new Set(asked.exclude || []);
      const candidates = ["attic", "buildbox"].filter(machine => !exclude.has(machine));
      return json({ ts: 1, project: "demo", kind: "run", count: 1, needs: {}, none: !candidates.length, reservationMs: 600000,
        placements: candidates.slice(0, 1).map(machine => ({ machine, state: "free", reason: "", reservation: { id: `r-${machine}-${seen.length}`, expiresMs: Date.now() + 600000 } })),
        machines: ["attic", "buildbox"].map(row) });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const extra = { RELAY_URL: `http://127.0.0.1:${server.address().port}` };

  const ran = await world.run(sh("echo ran"), { extra });
  assert.equal(ran.code, 0, ran.err);
  assert.match(ran.err, /running on Build box/);
  const placeCalls = seen.filter(([m, u]) => m === "POST" && u === "/machines/place");
  assert.equal(placeCalls.length, 2, "the refusal asked the keeper again at once, within one wait");
  assert.deepEqual(JSON.parse(placeCalls[1][2]).exclude, ["attic"]);
  assert.ok(reports.some(report => /r-attic-/.test(report.id) && report.failed === true), "the refused reservation was given back, not held for the TTL");
  assert.ok(reports.some(report => /r-buildbox-/.test(report.id) && !report.failed), "the used reservation reported in");

  // Nothing placeable: the one line names the client's own reasons, nothing starts.
  world.put("mode", "stuck");
  reports.length = 0;
  const none = await world.run(["--wait", "0s", ...sh("echo nope")], { extra });
  assert.equal(none.code, 1);
  assert.match(none.err, /no machine could take it: attic \(.*Connection refused/);
  assert.doesNotMatch(none.out, /nope/);
  assert.equal(reports.filter(report => report.failed).length, 1, "the one failed try was given back, not one per poll");
});

// #19113, fault 9 of #19196: the hub goes away after a first refusal, with --wait. The re-ask after
// a give-back must not read fields off the dead answer (a TypeError): one line, then today's rules.
test("the hub going away after a refusal falls back to the usual rules, said in one line", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t);
  world.put("project/f.txt", "");
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      seen.push([req.method, req.url, body]);
      const json = obj => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/enroll" || req.url === "/machines/place/report") return json({ ok: true });
      if (req.url === "/health") return json({ ok: true, keeperMode: "on" });
      if (req.url !== "/machines/place") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not found" })); }
      if (seen.filter(call => call[1] === "/machines/place").length > 1) {
        // The hub went away mid-wait: every later ask is a 404.
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "not found" }));
      }
      // The first answer offers a machine that is not an added machine here, so the try is given
      // back and the keeper is asked again at once — into the dead hub.
      return json({ ts: 1, project: "demo", kind: "run", count: 1, needs: {}, none: false, reservationMs: 600000,
        placements: [{ machine: "attic", state: "free", reason: "", reservation: { id: "r-attic", expiresMs: Date.now() + 600000 } }],
        machines: [{ machine: "attic", state: "free", reason: "", loadPct: 10, memPct: 20, swapPct: 0, diskFreePct: 80, cores: 8, platform: "linux", slots: 4, taken: 0, left: 4 }] });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const extra = { RELAY_URL: `http://127.0.0.1:${server.address().port}` };

  const got = await world.run(["--wait", "1m", ...sh("echo ran")], { extra });
  assert.equal(got.code, 0, got.err);
  assert.equal(got.out, "ran\n");
  assert.match(got.err, /hub went away/i);
  assert.match(got.err, /running on Build box/);
});

// #19113, decision B of #19274 as redesigned in #19280: with the keeper on, a person's pin keeps
// the run here unasked; in advise mode the old path decides and starts first, and one dry ask
// after it says what the keeper would have chosen.
test("TRANTOR_UP_HERE=1 keeps a run here unasked when the keeper is on; advise is one dry line after the start", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t);
  world.put("project/f.txt", "");
  let asked = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const json = obj => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/health") {
        const hm = () => { try { return readFileSync(world.at("health-mode"), "utf8").trim(); } catch { return "on"; } };
        return json({ ok: true, keeperMode: hm() });
      }
      if (req.url === "/enroll" || req.url === "/machines/place/report") return json({ ok: true });
      if (req.url !== "/machines/place") { res.writeHead(404, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "not found" })); }
      asked += 1;
      return json({ ts: 1, advisory: true, placements: [{ machine: "buildbox", state: "free", reason: "", reservation: { id: "r-adv", expiresMs: Date.now() + 600000 } }], none: false,
        machines: [{ machine: "buildbox", state: "free", reason: "", loadPct: 10, memPct: 20, swapPct: 0, diskFreePct: 80, cores: 8, platform: "linux", slots: 4, taken: 0, left: 4 }] });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const extra = { RELAY_URL: `http://127.0.0.1:${server.address().port}` };

  const pinned = await world.run(sh("echo pinned-here"), { extra: { ...extra, TRANTOR_UP_HERE: "1" } });
  assert.equal(pinned.code, 0, pinned.err);
  assert.equal(pinned.out, "pinned-here\n");
  assert.match(pinned.err, /running on this machine: .*TRANTOR_UP_HERE=1/);
  assert.equal(asked, 0, "a pinned run never asks the hub");

  // The pinned run cached the answered mode for a minute (#19284 finding 2) — the flip below
  // pretends the hub changed its mind, so the cache goes with it, as that much time passing.
  world.put("health-mode", "advise");
  rmSync(world.at("here/.agent-bus/keeper-mode.json"), { force: true });
  const advised = await world.run(sh("echo usual-rules"), { extra });
  assert.equal(advised.code, 0, advised.err);
  assert.equal(advised.out, "usual-rules\n");
  assert.match(advised.err, /running on Build box/, "the old rules decided and the job ran there");
  assert.match(advised.err, /the keeper would have chosen buildbox — nothing was held/);
  assert.equal(asked, 1, "exactly one advice ask, after the start, holding nothing");
});

// #19113, finding A of #19274: a failed answer of the hub never means "start here" by itself. The
// real reason is said in plain words; then: a named machine is used, else nothing starts and the
// line says what to do. (An old hub's 404 is different: the usual rules decide wholesale.)
test("a failed hub answer says its reason and never starts the job here by itself", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t);
  world.put("project/f.txt", "");
  const mode = () => { try { return readFileSync(world.at("mode"), "utf8").trim(); } catch { return "fail"; } };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/enroll") return json(200, { ok: true });
      if (req.url === "/machines/place/report") return json(200, { ok: true });
      if (req.url === "/health") return json(200, { ok: true, keeperMode: "on" });
      if (req.url !== "/machines/place") return json(404, { error: "not found" });
      const m = mode();
      if (m === "500") return json(500, { error: "the hub's store is not answering" });
      if (m === "stale") return json(401, { error: "stale" });
      return json(200, { ok: true });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const extra = { RELAY_URL: `http://127.0.0.1:${server.address().port}` };

  // With the configured default machine, the job goes there — the hub's reason is said first.
  world.put("mode", "500");
  const withDefault = await world.run(sh("echo default-machine"), { extra });
  assert.equal(withDefault.code, 0, withDefault.err);
  assert.equal(withDefault.out, "default-machine\n");
  assert.match(withDefault.err, /the hub could not place the job: .*store is not answering/);
  assert.match(withDefault.err, /running on Build box/);

  // No machine named: nothing starts here, and the line says what to do.
  const bare = runWorld(t, { config: { seatMachine: "" } });
  bare.put("project/f.txt", "");
  const nowhere = await bare.run(sh("echo must-not-run"), { extra });
  assert.equal(nowhere.code, 1);
  assert.equal(nowhere.out, "");
  assert.doesNotMatch(nowhere.err, /running on this machine/);
  assert.match(nowhere.err, /the hub could not place the job: .*store is not answering/);
  assert.match(nowhere.err, /no machine is named/);
  assert.match(nowhere.err, /--machine|seatMachine/);

  // A stale signature reads as the clock, not as a missing seat.
  world.put("mode", "stale");
  const skewed = await world.run(sh("echo clock"), { extra });
  assert.equal(skewed.code, 0, skewed.err);
  assert.match(skewed.err, /clock/i);
});

// #19113, finding C of #19274: a configured default the keeper reads as "away" is probed over SSH
// like the old rules, said with its reason; the usual rules then use the default.
test("a configured default with no fresh heartbeat is probed over SSH and said (run)", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t);
  world.put("project/f.txt", "");
  const away = { machine: "buildbox", state: "away", reason: "no heartbeat for 120s" };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/health") return json(200, { ok: true, keeperMode: "on" });
      if (req.url === "/enroll") return json(200, { ok: true });
      if (req.url === "/machines/place/report") return json(200, { ok: true });
      if (req.url === "/machines/health") return json(200, { ok: true });
      if (req.url === "/machines/keeper") return json(200, { machines: [away] });
      if (req.url === "/machines/place") return json(200, { ts: 1, placements: [], none: true, reservationMs: 600000, machines: [away] });
      return json(404, { error: "not found" });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const r = await world.run(sh("echo default-away"), { extra: { RELAY_URL: `http://127.0.0.1:${server.address().port}` } });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /buildbox has no fresh heartbeat — probed over SSH: no answer/);
  assert.match(r.err, /running on Build box/, "the usual rules use the configured default");
});

// #19274, finding J: a run longer than the reservation TTL renews its slot while the job lives,
// and reports in at the end.
test("a long run renews its reservation while it lives", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t);
  world.put("project/f.txt", "");
  const reports = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/enroll") return json(200, { ok: true });
      if (req.url === "/machines/place/report") { reports.push(JSON.parse(body || "{}")); return json(200, { ok: true }); }
      if (req.url === "/health") return json(200, { ok: true, keeperMode: "on" });
      if (req.url !== "/machines/place") return json(404, { error: "not found" });
      return json(200, { ts: 1, placements: [{ machine: "buildbox", state: "free", reason: "", reservation: { id: "r1", expiresMs: Date.now() + 600000 } }], none: false, reservationMs: 600000,
        machines: [{ machine: "buildbox", state: "free", reason: "", loadPct: 10, memPct: 20, swapPct: 0, diskFreePct: 80, cores: 8, platform: "linux", slots: 4, taken: 0, left: 4 }] });
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const r = await world.run(sh("sleep 3"), { extra: { RELAY_URL: `http://127.0.0.1:${server.address().port}`, KEEPER_RESERVATION_RENEW_MS: "1000" } });
  assert.equal(r.code, 0, r.err);
  assert.ok(reports.some(b => b.renew === true), "the slot was renewed while the job lived");
  assert.ok(reports.some(b => b.renew !== true && b.failed !== true), "and reported in at the end");
});

// #19281 finding 2: the mode question is asked only when its answer can matter. A named machine
// (--machine, "here" included) and a folder that is not a git project (the job stays here) never
// question /health at all.
test("--machine here and a non-git folder never question the keeper mode", async t => {
  const { createServer } = await import("node:http");
  const world = runWorld(t);
  world.put("project/f.txt", "");
  let healthHits = 0;
  const server = createServer((req, res) => {
    if (req.url === "/health") healthHits += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, keeperMode: "on" }));
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const extra = { RELAY_URL: `http://127.0.0.1:${server.address().port}` };

  const pinned = await world.run(["--machine", "here", ...sh("echo local")], { extra });
  assert.equal(pinned.code, 0, pinned.err);
  assert.equal(pinned.out, "local\n");
  assert.equal(healthHits, 0, "a named machine asks the hub nothing");

  const noGit = await world.run(sh("echo nogit"), { extra, cwd: "here" });
  assert.equal(noGit.code, 0, noGit.err);
  assert.equal(noGit.out, "nogit\n");
  assert.equal(healthHits, 0, "a non-git folder asks the hub nothing");
});
