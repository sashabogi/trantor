// #19011: a refusal of the hub must not end a seat's runner. The real runner against a private hub that enforces
// the orchestrator lease, which is what refuses a question about somebody else's card.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { CardHolds } from "../../lib/card-holds.mjs";
import { generate, loadOrCreateInstance } from "../../lib/identity.mjs";
import { sfetchJson } from "../../lib/signed-fetch.mjs";
import { whileRunning } from "../lib/drill-waits.mjs";
import { killRunner, spawnRunner } from "../lib/runner-process.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { ended } from "../lib/waits.mjs";

const project = "refused", seat = `worker:${project}`, other = `other:${project}`, leadName = `main:${project}`;
const git = (dir, ...args) => execFileSync("git", ["-c", "user.name=drill", "-c", "user.email=drill@example.test", ...args],
  { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000 }).trim();

/// Passes everything to the hub, except what `answer(path, body)` takes over.
async function between(t, base, answer) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", chunk => chunks.push(chunk));
    req.on("end", async () => {
      const body = Buffer.concat(chunks);
      const own = answer(req.url, body.length ? JSON.parse(body) : null);
      if (own === "cut") return req.socket.destroy();
      try {
        const { host: _host, connection: _connection, "content-length": _length, ...headers } = req.headers;
        const r = own || await fetch(base + req.url, { method: req.method, headers, body: body.length ? body : undefined });
        const text = own ? JSON.stringify(own.json) : await r.text();
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(text);
      } catch { req.socket.destroy(); }
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function ledSeat(t, { answer = () => null, env = {}, preload = "" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "refused-question-"));
  const closing = [];
  t.after(async () => { for (const close of closing.reverse()) await close(); rmSync(dir, { recursive: true, force: true }); });
  const home = join(dir, "home"), bus = join(home, ".agent-bus"), bin = join(dir, "bin"), repo = join(dir, "main");
  const tree = join(bus, "worktrees", project, "worker"), turnsFile = join(dir, "prompts.jsonl");
  for (const path of [join(dir, ".agent-bus"), join(bus, "keys"), bin, repo]) mkdirSync(path, { recursive: true });
  git(repo, "init", "-qb", "main");
  git(repo, "commit", "--allow-empty", "-qm", "initial");
  git(repo, "remote", "add", "origin", repo);
  git(repo, "worktree", "add", "-q", "-b", "seat/worker", tree);
  // Work on the seat branch that names no card: a contract without a base has to be asked about.
  git(tree, "commit", "--allow-empty", "-qm", "earlier work");
  const base = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(bin, "herdr"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
import * as fs from "node:fs";
import { execFileSync } from "node:child_process";
execFileSync("git", ["-c", "user.name=drill", "-c", "user.email=drill@example.test", "commit", "--allow-empty", "-qm", "work of this turn"]);
fs.appendFileSync(${JSON.stringify(turnsFile)}, JSON.stringify(fs.readFileSync(${JSON.stringify(join(bus, `turn-worker-${project}.txt`))}, "utf8")) + "\\n");
console.log("The drill seat read its whole prompt, checked each message it carried and recorded all of them for the regression.");
`, { mode: 0o755 });

  const people = { owner: { name: "owner", ...generate() }, lead: { name: leadName, ...generate() },
    seat: { name: seat, kind: "agent", createdAt: Date.now(), ...generate() }, other: { name: other, ...generate() } };
  const config = join(dir, "orchestration.json");
  writeFileSync(config, JSON.stringify({ projects: { [project]: { enabled: true, hub: "http://127.0.0.1", mode: "ask", concurrency: 1,
    hosts: ["main", "spare"].map(machine => ({ machine, session: `${machine}:${project}`, checkout: dir, agent: "claude",
      pubkey: machine === "main" ? people.lead.pubkey : generate().pubkey })) } } }));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", AGENT_BUS_DIR: join(dir, ".agent-bus"), TRANTOR_ORCHESTRATION_FILE: config } });
  closing.push(() => hub.stop());
  const call = async (identity, path, payload) => {
    const r = await sfetchJson(hub.base + path, { identity, ...(payload ? { payload } : { method: "GET" }) });
    const json = await r.json();
    assert.ok(r.ok, `${path}: ${r.status} ${JSON.stringify(json)}`);
    return json;
  };
  await call(people.owner, "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  for (const who of [people.lead, people.seat, people.other]) {
    const { token } = await call(people.owner, "/invite", { scopes: [{ project, role: "write" }] });
    await call(who, "/enroll", { token, name: who.name, kind: "agent" });
  }
  // The runner finds its key where an enrolled seat keeps it.
  process.env.AGENT_BUS_DIR = bus;
  const { keyPath } = await import("../../lib/identity.mjs");
  writeFileSync(keyPath(seat), JSON.stringify(people.seat), { mode: 0o600 });
  const instance = loadOrCreateInstance(people.lead, people.lead.pubkey.slice(0, 12));
  const { generation } = await call(instance, "/orchestrator/lease", { project, machine: "main" });
  const lead = (path, payload) => call(instance, path, { project, orchestratorGeneration: generation, by: leadName, ...payload });
  const url = await between(t, hub.base, answer);
  const turns = () => { try { return readFileSync(turnsFile, "utf8").trim().split("\n").map(line => JSON.parse(line)); } catch { return []; } };
  let runner;
  const drill = {
    base, turns, lead, bus,
    get runner() { return runner; },
    start() {
      runner = spawnRunner([...(preload ? ["--import", preload] : []), resolve("bin/crew-runner.mjs"), "codex", tree, "--await-contract"], {
        cwd: resolve("."), stdio: ["ignore", "pipe", "pipe"],
        env: drillEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: url, RELAY_PROJECT: project, CREW_PERSONA: "worker",
          CREW_RUNNER_ID: "drill-runner", TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_NO_DESKTOP_NOTIFY: "1",
          TRANTOR_SECRETS_BACKEND: "file", TRANTOR_RETRY_MS: "300,300", ...env }),
      });
      const started = runner;
      started.output = "";
      for (const stream of [started.stdout, started.stderr]) stream.on("data", chunk => { started.output += chunk; });
      closing.push(() => killRunner(started));
      return drill.until(() => started.output.includes("long-polling the bus as"), "the runner to reach its poll");
    },
    until: (check, what) => whileRunning(runner, check, what, () => runner.output.slice(-3000)),
    card: async (title, assignee) => { const made = await lead("/task", { title, assignee }); const id = made.id ?? made.task?.id; assert.ok(id, JSON.stringify(made)); return id; },
    contract: (card, more = "") => lead("/send", { from: leadName, to: seat, kind: "contract", text: `Contract: #${card} build it.${more}` }),
    said: async () => (await call(instance, `/inbox?session=${encodeURIComponent(leadName)}&since=0&peek=1`)).messages.filter(m => m.from === seat),
    told: async () => (await drill.said()).filter(m => m.to === leadName),
    peer: async () => (await call(people.owner, `/peers?project=${project}`)).peers.find(p => p.session === seat),
    looks: () => JSON.parse(readFileSync(join(bus, `seat-state-worker-${project}.json`), "utf8")).holds?.[0]?.tries || 0,
  };
  return drill;
}

test("a contract for somebody else's card is held, its sender hears it once, and the assignment starts it", async t => {
  const drill = await ledSeat(t);
  await drill.start();
  const card = await drill.card("Somebody else's work", other);
  const { id } = await drill.contract(card);
  const [notice] = await drill.until(async () => { const told = await drill.told(); return told.length && told; }, "the sender to be told");
  assert.match(notice.text, new RegExp(`card #${card} isn't assigned to me`));
  assert.deepEqual([notice.re, notice.kind], [id, "alert"]);

  // Work on a card of its own goes on meanwhile.
  const own = await drill.card("The seat's own work", seat);
  await drill.contract(own, `\nbase: ${drill.base}`);
  await drill.until(() => drill.turns().length === 1, "the other contract to run");
  assert.ok(!drill.turns()[0].includes(`Contract: #${card} `), "the held contract stays out of that turn");

  // A restart keeps the hold and does not say it again.
  await killRunner(drill.runner);
  await drill.start();
  const looked = drill.looks();
  await drill.until(() => drill.looks() >= looked + 2, "two more looks at the card");
  await drill.until(async () => (await drill.peer()).status === `waiting: card #${card} isn't assigned to me`, "the board to say what is missing");
  assert.equal((await drill.told()).filter(m => /isn't assigned to me/.test(m.text)).length, 1);
  assert.equal(drill.turns().filter(prompt => prompt.includes(`Contract: #${card} `)).length, 0, "no turn while it waits");

  await drill.lead("/task/update", { id: card, assignee: seat, reassign: true, note: `base: ${drill.base}` });
  await drill.until(() => drill.turns().some(prompt => prompt.includes(`Contract: #${card} `)), "the held contract to start by itself");
});

test("a withdrawn contract ends the wait, and the next one runs", async t => {
  const drill = await ledSeat(t);
  await drill.start();
  const card = await drill.card("Somebody else's work", other);
  const { id } = await drill.contract(card);
  await drill.until(async () => (await drill.told()).length, "the sender to be told");
  await drill.lead("/send", { from: leadName, to: seat, kind: "cancel", re: id, text: "not this one" });
  await drill.until(async () => (await drill.peer()).status === "idle", "the seat to be idle again");
  assert.equal(drill.looks(), 0);
  const own = await drill.card("The seat's own work", seat);
  await drill.contract(own, `\nbase: ${drill.base}`);
  await drill.until(() => drill.turns().length === 1, "the next contract to run");
  assert.ok(!drill.turns()[0].includes(`Contract: #${card} `));
});

test("a hub that fails or hangs up on the question costs time, not the runner", async t => {
  const answers = ["cut", { status: 503, json: { error: "hub starting" } }];
  const drill = await ledSeat(t, { answer: (path, body) => path === "/send" && body.kind === "ask" ? answers.shift() || null : null });
  await drill.start();
  const card = await drill.card("The seat's own work", seat);
  await drill.contract(card);
  const [ask] = await drill.until(async () => { const told = await drill.told(); return told.length && told; }, "the question to arrive");
  assert.equal(ask.kind, "ask");
  assert.equal(answers.length, 0);
  assert.match(drill.runner.output, /hub starting: 1 message\(s\) stay queued/);
});

test("an error of the runner itself ends it with exit 1, says so and takes the seat off the board", async t => {
  // Breaks the first contract inside the runner, far from the hub.
  const preload = `data:text/javascript,${encodeURIComponent(`
    const flat = Array.prototype.flatMap;
    Array.prototype.flatMap = function (...args) { if (this[0]?.kind === "contract") throw new RangeError("drill bug"); return flat.apply(this, args); };`)}`;
  const drill = await ledSeat(t, { preload });
  await drill.start();
  assert.ok(await drill.peer());
  const card = await drill.card("The seat's own work", seat);
  await drill.contract(card);
  await ended(drill.runner);
  assert.equal(drill.runner.exitCode, 1, drill.runner.output.slice(-2000));
  assert.match(drill.runner.output, /ENDED: RangeError: drill bug/);
  assert.equal(await drill.peer(), undefined);
  assert.ok((await drill.told()).some(m => m.kind === "alert" && /ended by an error in its runner: drill bug.*1 message\(s\) are kept/.test(m.text)));
  assert.ok((await drill.said()).some(m => m.to === "all" && /drill bug/.test(m.text)));
  assert.equal(JSON.parse(readFileSync(join(drill.bus, `seat-state-worker-${project}.json`), "utf8")).wake.length, 1);
});

test("the waits between two looks grow to two minutes, and an expired contract is let go", async () => {
  let at = 1000, saved = [];
  const holds = new CardHolds({ session: seat, waits: [30e3, 60e3, 120e3, 300e3], ttlMs: 3600e3, now: () => at,
    save: rows => { saved = rows; }, readCard: async () => ({ id: 7, assignee: other, status: "doing" }) });
  const message = { id: 1, ts: at, from: leadName, to: seat, text: "Contract: #7 build it." };
  const later = { id: 2, ts: at, from: leadName, to: seat, text: "Contract: #8 build it." };
  assert.deepEqual(holds.add({ card: 7, to: leadName, messages: [message, later], foreign: true }), [1]);
  assert.deepEqual(holds.free([message, later]), [later]);
  const waits = [holds.dueAt() - at];
  while (at < 1800e3) { at = holds.dueAt(); assert.deepEqual(await holds.check([message]), [7]); waits.push(holds.dueAt() - at); }
  assert.deepEqual([waits.slice(0, 4), Math.max(...waits)], [[30e3, 60e3, 120e3, 120e3], 120e3]);
  at = 3700e3;
  assert.deepEqual(await holds.check([message]), []);
  assert.deepEqual(holds.free([message]), [message]);
  holds.keep([]);
  assert.deepEqual(saved, []);
});
