#!/usr/bin/env node
// #19113, the #19281 look (findings 1 and 4) and the #19284 look (finding 2): the keeper-mode
// question is plain and cheap, its answer is remembered for a minute in a file of its own in the
// bus folder (never config.json), a stale entry is dropped when the world disagrees (a keeper
// flip, a /machines/place 404, a clock in the future), and a dry ask never reports.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { clearKeeperModeCache, keeperModeFromHealth, keeperModeCachePath, keeperModeReask, KEEPER_MODE_CACHE_MS, placeFromHub } from "../../lib/machine-placement.mjs";

const busFolder = () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-mode-cache-"));
  writeFileSync(join(dir, "config.json"), JSON.stringify({ machineLabel: "laptop" }));
  return { dir, file: join(dir, "keeper-mode.json") };
};

function healthServer(handler) {
  const server = createServer(handler);
  return new Promise(done => server.listen(0, "127.0.0.1", () => done(server)));
}

test("the health question is plain: no signature headers, config.json is not touched, and the answer is cached for a minute in a file of its own", async t => {
  const seen = [];
  const server = await healthServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, keeperMode: "advise" }));
  });
  t.after(() => server.close());
  const { dir, file } = busFolder();
  const hub = `http://127.0.0.1:${server.address().port}`;
  const configBytes = readFileSync(join(dir, "config.json"), "utf8");

  const mode = await keeperModeFromHealth({ hub, file });
  assert.equal(mode, "advise");
  assert.equal(seen.length, 1);
  assert.ok(!seen[0]["x-relay-signature"] && !seen[0]["x-relay-pubkey"] && !seen[0].authorization,
    "a plain question: no identity, no key, no enroll");
  assert.equal(readFileSync(join(dir, "config.json"), "utf8"), configBytes, "config.json is not rewritten");
  const cached = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(cached.hub, hub);
  assert.equal(cached.mode, "advise");

  // Within the minute the answer is served from the cache: the hub is not asked again.
  const again = await keeperModeFromHealth({ hub, file });
  assert.equal(again, "advise");
  assert.equal(seen.length, 1, "a warm cache asks the hub nothing");

  // A stale entry asks again.
  const stale = JSON.parse(readFileSync(file, "utf8"));
  stale.at = Date.now() - KEEPER_MODE_CACHE_MS - 1;
  writeFileSync(file, JSON.stringify(stale));
  const reasked = await keeperModeFromHealth({ hub, file });
  assert.equal(reasked, "advise");
  assert.equal(seen.length, 2, "a minute-old entry is re-asked");

  // A time in the future counts as no answer: the hub is asked, not the wrong mode trusted.
  const future = JSON.parse(readFileSync(file, "utf8"));
  future.at = Date.now() + 60_000;
  writeFileSync(file, JSON.stringify(future));
  const futured = await keeperModeFromHealth({ hub, file });
  assert.equal(futured, "advise");
  assert.equal(seen.length, 3, "a future timestamp is stale by definition");
});

test("clearKeeperModeCache drops the remembered mode; a missing file is fine", () => {
  const { file } = busFolder();
  clearKeeperModeCache(file);
  assert.equal(existsSync(file), false);
  writeFileSync(file, JSON.stringify({ hub: "http://h", mode: "on", at: Date.now() }));
  clearKeeperModeCache(file);
  assert.equal(existsSync(file), false, "the cache file is gone after a clear");
});

test("a 404 of /machines/place clears the remembered mode, and this ask goes the old way at once", async t => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-mode-404-"));
  const file = join(dir, "keeper-mode.json");
  writeFileSync(file, JSON.stringify({ hub: "http://127.0.0.1:9", mode: "on", at: Date.now() }));
  const oldBus = process.env.AGENT_BUS_DIR;
  process.env.AGENT_BUS_DIR = dir;
  t.after(() => { if (oldBus === undefined) delete process.env.AGENT_BUS_DIR; else process.env.AGENT_BUS_DIR = oldBus; });
  const post = async () => ({ ok: false, status: 404, json: { error: "unknown route" } });
  const answer = await placeFromHub("demo", { kind: "seat", agent: "codex", count: 1, hub: "http://127.0.0.1:9", post });
  assert.equal(answer.ok, false);
  assert.equal(answer.hubAway, true, "a 404 is hub away: the caller's usual rules decide");
  assert.equal(existsSync(file), false, "the remembered mode is dropped at once");
});

test("a cold cache asks with a 300 ms limit; an unanswered hub reads as off and one detached re-ask corrects the cache", async t => {
  const server = await healthServer((req, res) => {
    // The hub hangs every route, like a dropped network.
    req.on("close", () => {});
  });
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const { file } = busFolder();
  const hub = `http://127.0.0.1:${server.address().port}`;
  const reasks = [];
  const started = Date.now();
  const mode = await keeperModeFromHealth({ hub, file, spawnReask: (h, f) => reasks.push([h, f]) });
  const elapsed = Date.now() - started;
  assert.equal(mode, "off", "unknown means off");
  assert.ok(elapsed < 1500, `the cold question is bounded (${elapsed}ms)`);
  assert.deepEqual(reasks, [[hub, file]], "one background re-ask is scheduled after the start");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).mode, "off", "the guess is cached too");

  // The re-ask with an answering hub corrects the cache for the next command, and it never
  // schedules another re-ask of its own.
  let answered = 0;
  const good = await healthServer((req, res) => {
    answered += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, keeperMode: "on" }));
  });
  t.after(() => good.close());
  const goodHub = `http://127.0.0.1:${good.address().port}`;
  await keeperModeReask({ hub: goodHub, file });
  assert.equal(answered, 1);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).mode, "on");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).hub, goodHub);
  const next = await keeperModeFromHealth({ hub: goodHub, file, spawnReask: () => assert.fail("an answered hub schedules no re-ask") });
  assert.equal(next, "on");
  assert.equal(answered, 1, "the warm cache asks nothing");
});

test("a bus folder without a config.json gets only the cache file, never a config.json", () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-mode-nocfg-"));
  const file = join(dir, "keeper-mode.json");
  const ask = async () => ({ answered: true, mode: "on" });
  return keeperModeFromHealth({ hub: "http://127.0.0.1:9", file, ask, spawnReask: () => {} }).then(mode => {
    assert.equal(mode, "on");
    assert.deepEqual(readdirSync(dir).sort(), ["keeper-mode.json"], "only the cache file appears; no config.json is created");
  });
});

test("the default cache path is a file of its own beside config.json in the bus folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-mode-path-"));
  const path = keeperModeCachePath({ AGENT_BUS_DIR: dir, HOME: dir, RELAY_DATA_DIR: "" });
  assert.equal(path, join(dir, "keeper-mode.json"));
  assert.ok(!path.endsWith("config.json"));
});

test("a failed rename sweeps its temp: no keeper-mode.json.*.tmp leaks (#19300 finding 3)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-mode-rename-fail-"));
  const file = join(dir, "keeper-mode.json");
  mkdirSync(file);   // a directory at the cache path: the write succeeds, the rename must fail
  const ask = async () => ({ answered: true, mode: "on" });
  const mode = await keeperModeFromHealth({ hub: "http://127.0.0.1:9", file, ask, spawnReask: () => {} });
  assert.equal(mode, "on");
  assert.deepEqual(readdirSync(dir), ["keeper-mode.json"], "no .tmp file is left when the rename fails");
});

test("a dry ask never reports: a timed-out dry placement posts no release and answers within its second", async t => {
  const posts = [];
  const server = await healthServer((req, res) => {
    let body = "";
    req.on("data", c => { body += c; });
    req.on("end", () => {
      posts.push([req.url, body]);
      // /machines/place hangs forever; the client must cut it at its own timeout.
      req.on("close", () => {});
    });
  });
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const hub = `http://127.0.0.1:${server.address().port}`;
  // Like the real signedPost: the timeout is the caller's option, an exceeded one reads as a lost
  // answer. /machines/place hangs; a compensating report would be recorded here.
  const post = (url, payload, { timeoutMs = 8000 } = {}) => {
    posts.push([url, JSON.stringify(payload)]);
    return new Promise(resolve => setTimeout(() => resolve({ ok: false, status: 0, timedOut: true, reason: `timed out after ${timeoutMs}ms` }), timeoutMs));
  };
  const started = Date.now();
  const answer = await placeFromHub("demo", { kind: "seat", agent: "codex", count: 1, dry: true, timeoutMs: 1000, hub, post });
  const elapsed = Date.now() - started;
  assert.equal(answer.ok, false);
  assert.equal(answer.failed, true);
  assert.match(answer.reason, /timed out/);
  assert.ok(elapsed < 2500, `a dry ask bounds at its own second, no report post after it (${elapsed}ms)`);
  assert.ok(posts.every(([url]) => url !== "/machines/place/report"), "dry holds no slot: nothing to release");
});
