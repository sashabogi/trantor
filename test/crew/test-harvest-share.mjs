// #17511: a harvest on one machine counts for a seat on another; the card's note carries the receipt.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";

const project = "tt-share";
const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

async function board(t) {
  const notes = new Map(), hub = { notes, down: false };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const url = new URL(req.url, "http://fixture");
      const card = id => ({ id, notes: notes.get(id) || [] });
      let answer = { ok: true };
      if (url.pathname === "/task/update") {
        const update = JSON.parse(body);
        notes.set(update.id, [...(notes.get(update.id) || []), { by: update.by, text: update.note }]);
      }
      if (url.pathname === "/card") answer = { task: card(Number(url.searchParams.get("id"))) };
      if (url.pathname === "/tasks") answer = { tasks: [...notes.keys()].map(card) };
      res.writeHead(hub.down ? 503 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(hub.down ? {} : answer));
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  hub.url = `http://127.0.0.1:${server.address().port}`;
  return hub;
}

// Two machines: each has its own clone and its own ~/.agent-bus. They share only origin and the hub.
async function machines(t) {
  const hub = await board(t), root = mkdtempSync(join(tmpdir(), "tt-share-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "origin.git");
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const machine = name => {
    const home = join(root, name), repo = join(home, "repo");
    mkdirSync(home);
    git(home, "clone", "-q", origin, repo);
    git(repo, "config", "user.name", name); git(repo, "config", "user.email", `${name}@example.test`);
    const env = drillEnv({ HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: hub.url, RELAY_PROJECT: project });
    const cli = (script, ...args) => new Promise(done => {
      const child = spawn(process.execPath, [resolve("bin", script), ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { out += chunk; });
      child.on("close", code => done({ code, out }));
    });
    const commit = (file, message) => {
      writeFileSync(join(repo, file), `${message}\n`);
      git(repo, "add", file); git(repo, "commit", "-qm", message);
      return git(repo, "rev-parse", "HEAD");
    };
    return { home, repo, cli, commit };
  };
  const lead = machine("lead");
  git(lead.repo, "checkout", "-qB", "main");
  lead.commit("start.txt", "start"); git(lead.repo, "push", "-q", "-u", "origin", "main");
  const server = machine("server");
  git(server.repo, "checkout", "-qb", "seat/codex");
  // The lead lands the seat's commit in another shape, so git alone cannot tell that it is the same work.
  const land = seat => {
    git(server.repo, "push", "-qf", "origin", "seat/codex");
    git(lead.repo, "fetch", "-q", "origin");
    git(lead.repo, "cherry-pick", "-n", seat);
    const main = lead.commit("release.txt", `landed ${seat}`);
    git(lead.repo, "push", "-q", "origin", "main");
    return main;
  };
  return { hub, lead, server, land };
}

test("the card named in the commit carries the receipt to the seat's machine", async t => {
  const { hub, lead, server, land } = await machines(t);
  const seat = server.commit("work.txt", "seat work #42"), main = land(seat);
  assert.equal((await server.cli("sync.mjs")).code, 1);
  const harvest = await lead.cli("harvest.mjs", seat, main);
  assert.equal(harvest.code, 0, harvest.out);
  assert.equal(hub.notes.get(42)[0].text, `harvested ${seat.slice(0, 7)} as ${main.slice(0, 7)}`);

  const dry = await server.cli("sync.mjs", "--dry-run");
  assert.equal(dry.code, 0, dry.out);
  assert.equal(git(server.repo, "rev-parse", "HEAD"), seat);
  const sync = await server.cli("sync.mjs");
  assert.equal(sync.code, 0, sync.out);
  assert.equal(git(server.repo, "rev-parse", "HEAD"), main);
  const kept = JSON.parse(readFileSync(join(server.home, ".agent-bus", `harvest-${project}.json`), "utf8")).receipts;
  assert.deepEqual(kept.map(r => [r.seat, r.main, r.card]), [[seat, main, 42]]);
});

test("a card given only to the harvest is found on the board", async t => {
  const { lead, server, land } = await machines(t);
  const seat = server.commit("work.txt", "seat work"), main = land(seat);
  await lead.cli("harvest.mjs", seat, main, "--card", "43");
  const sync = await server.cli("sync.mjs");
  assert.equal(sync.code, 0, sync.out);
  assert.equal(git(server.repo, "rev-parse", "HEAD"), main);
});

test("a note that names a commit outside main drops nothing", async t => {
  const { hub, server, land } = await machines(t);
  const landed = server.commit("work.txt", "seat work #42");
  land(landed);
  const seat = server.commit("more.txt", "more seat work #42");
  hub.notes.set(42, [{ by: "x", text: `harvested ${seat.slice(0, 7)} as ${landed.slice(0, 7)}` }]);
  const sync = await server.cli("sync.mjs");
  assert.equal(sync.code, 1, sync.out);
  assert.equal(git(server.repo, "rev-parse", "HEAD"), seat);
});

test("a hub that does not answer is said, and the refusal stands", async t => {
  const { hub, lead, server, land } = await machines(t);
  const seat = server.commit("work.txt", "seat work #42");
  await lead.cli("harvest.mjs", seat, land(seat));
  hub.down = true;
  const sync = await server.cli("sync.mjs");
  assert.equal(sync.code, 1);
  assert.match(sync.out, /Receipts from other machines could not be read/);
  assert.equal(git(server.repo, "rev-parse", "HEAD"), seat);
});
