#!/usr/bin/env node
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOutbox, OUTBOX_AGE_MS } from "../../lib/outbox.mjs";

function box(t, defaults = {}) {
  const dir = join(mkdtempSync(join(tmpdir(), "outbox-")), "box");
  t.after(() => rmSync(join(dir, ".."), { recursive: true, force: true }));
  const h = { dir, at: Date.now(), calls: [], logs: [], got: [], safe: true, dead: [], answer: () => ({ status: 200, json: { ok: true, id: 1 } }) };
  h.files = () => { try { return readdirSync(dir).sort(); } catch { return []; } };
  h.texts = () => h.files().map(name => JSON.parse(readFileSync(join(dir, name), "utf8")).payload.text);
  h.open = options => createOutbox({ dir, now: () => h.at, log: line => h.logs.push(line), alive: pid => !h.dead.includes(pid),
    knowsIds: async () => h.safe, delivered: (payload, json) => h.got.push([payload.text, json.id]),
    send: async payload => { h.calls.push(payload); return h.answer(payload); }, ...defaults, ...options });
  h.next = async out => { h.at += out.dueIn(); await out.retry(); };
  return h;
}
const down = () => { throw new Error("no answer"); };
const taken = id => () => ({ status: 200, json: { id } });
const msg = (text, to = "lead:demo") => ({ from: "seat:demo", to, text, kind: "alert" });

test("a taken message leaves nothing behind", async t => {
  const h = box(t), out = h.open();
  h.answer = () => { assert.equal(h.files().length, 1, "on disk before the first try"); return { status: 200, json: { id: 9 } }; };
  assert.equal((await out.post(msg("a"))).status, 200);
  assert.deepEqual(h.got, [["a", 9]]);
  assert.equal(out.owes(), false);
  assert.deepEqual(h.files(), []);
});

test("without an answer it is sent again with the same id, also by the next runner", async t => {
  const h = box(t);
  h.answer = down;
  const out = h.open({ owner: 1 });
  assert.equal((await out.post(msg("a"))).status, 0);
  await out.retry();
  assert.equal(h.calls.length, 1, "it pauses first");
  await h.next(out);
  h.answer = taken(4);
  h.dead = [1];
  await h.open({ owner: 2 }).retry();
  assert.equal(h.calls.length, 3);
  assert.equal(new Set(h.calls.map(c => c.requestId)).size, 1);
  assert.deepEqual(h.got, [["a", 4]]);
  assert.deepEqual(h.files(), []);
});

test("two runners of one seat keep each other's messages", async t => {
  const h = box(t);
  h.answer = down;
  const a = h.open({ owner: 1 }), b = h.open({ owner: 2 });
  await a.post(msg("a1"));
  await b.post(msg("b1"));
  await a.post(msg("a2"));
  assert.deepEqual(h.texts().sort(), ["a1", "a2", "b1"]);
  h.answer = taken(1);
  await h.next(b);
  assert.deepEqual(h.got.map(g => g[0]), ["b1"], "a living runner sends its own");
  h.dead = [1];
  const [c, d] = [h.open({ owner: 3 }), h.open({ owner: 4 })];
  await Promise.all([c.retry(), d.retry()]);
  assert.deepEqual(h.got.map(g => g[0]).sort(), ["a1", "a2", "b1"], "those of a dead one are taken over, once each");
});

test("a refusal is final; a busy, broken or not yet enrolled answer is not", async t => {
  const h = box(t), out = h.open();
  for (const status of [400, 403, 404, 409]) {
    h.answer = () => ({ status, json: { error: "no" } });
    assert.equal((await out.post(msg("refused"))).status, status);
    assert.equal(out.owes(), false);
  }
  for (const status of [401, 429, 500, 503]) {
    h.answer = () => ({ status, json: {} });
    assert.equal((await out.post(msg("later"))).status, 0);
  }
  assert.equal(h.files().length, 4);
});

test("a hub that does not know request ids never gets a message twice", async t => {
  const h = box(t), out = h.open();
  h.safe = false;
  h.answer = down;
  await out.post(msg("may have arrived"));
  await h.next(out);
  assert.equal(h.calls.length, 1);
  assert.match(h.logs.join("\n"), /gave up .*may have arrived/);
  h.answer = () => ({ status: 429, json: {} });
  await out.post(msg("not looked at"));
  h.answer = taken(1);
  await h.next(out);
  assert.deepEqual(h.got.map(g => g[0]), ["not looked at"]);
  const unreachable = h.open({ knowsIds: down });
  await unreachable.post(msg("hub is down"));
  assert.equal(h.calls.length, 3, "nothing is sent before the hub has said what it knows");
  await h.open().retry();
  assert.deepEqual(h.got.map(g => g[0]), ["not looked at", "hub is down"]);
});

test("order holds per reader, and one bad message ends", async t => {
  const h = box(t), out = h.open();
  h.answer = p => p.text === "parked" ? { status: 500, json: { error: "boom" } } : { status: 200, json: { id: 1 } };
  await out.post(msg("parked"));
  await out.post(msg("recovered"));
  await out.post(msg("other", "all"));
  assert.deepEqual(h.got.map(g => g[0]), ["other"], "recovered does not overtake parked");
  while (out.owes()) await h.next(out);
  assert.deepEqual(h.got.map(g => g[0]), ["other", "recovered"]);
  assert.equal(h.calls.filter(c => c.text === "parked").length, 10);
  assert.match(h.logs.join("\n"), /gave up .*boom: parked/);
});

test("age and number are bounded, and each message says when it was written", async t => {
  const h = box(t, { max: 3 }), out = h.open();
  h.answer = down;
  for (const text of ["1", "2", "3", "4"]) await out.post(msg(text));
  assert.deepEqual(h.texts(), ["2", "3", "4"]);
  h.at += OUTBOX_AGE_MS;
  const written = h.at;
  await out.post(msg("5"));
  h.at += 1;
  h.answer = taken(1);
  await h.next(out);
  assert.deepEqual(h.got.map(g => g[0]), ["5"]);
  assert.equal(h.calls.at(-1).writtenAt, written);
});

test("messages posted at the same time each get their own answer", async t => {
  const h = box(t), out = h.open();
  let id = 0;
  h.answer = () => ({ status: 200, json: { id: ++id } });
  const answers = await Promise.all([out.post(msg("a")), out.post(msg("b"))]);
  assert.deepEqual(answers.map(a => a.json.id).sort(), [1, 2]);
  assert.equal(h.calls.length, 2);
});

test("a half written message is named and set aside, the others go out", async t => {
  const h = box(t), out = h.open();
  h.answer = down;
  await out.post(msg("a"));
  await out.post(msg("b"));
  const [first] = h.files();
  writeFileSync(join(h.dir, first), '{"payload":{"te');
  h.answer = taken(1);
  await h.next(out);
  assert.deepEqual(h.got.map(g => g[0]), ["b"]);
  assert.match(h.logs.join("\n"), /cannot be read .*stays in .*\.bad/);
  assert.deepEqual(h.files(), [first.replace(".json", ".bad")]);
});

test("a helper sends for its runner, which still learns the id", async t => {
  const h = box(t), runner = h.open({ owner: 1 });
  h.answer = down;
  await runner.post(msg("a"));
  h.answer = taken(7);
  await h.open({ owner: 1, helper: true, delivered: () => assert.fail("that is for the runner") }).retry();
  assert.equal(h.calls.length, 2);
  await h.next(runner);
  assert.equal(h.calls.length, 2, "not sent again");
  assert.deepEqual(h.got, [["a", 7]]);
  assert.deepEqual(h.files(), []);
});

test("a half written temporary file does not stay on the disk", async t => {
  const h = box(t);
  h.answer = down;
  await h.open().post(msg("a"));
  const [kept] = h.files();
  const mine = `${kept}.${process.ppid}.tmp`;
  for (const name of [mine, `${kept}.${2 ** 30}.tmp`]) writeFileSync(join(h.dir, name), "half");
  h.open();
  assert.deepEqual(h.files(), [kept, mine], "a living writer keeps its own");
});
