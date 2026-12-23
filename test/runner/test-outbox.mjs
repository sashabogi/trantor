#!/usr/bin/env node
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOutbox, OUTBOX_AGE_MS } from "../../lib/outbox.mjs";

function box(t, { max } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "outbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const h = { file: join(dir, "outbox.json"), at: 1_000_000, calls: [], logs: [], got: [], answer: () => ({ status: 200, json: { ok: true, id: 1 } }) };
  h.open = () => createOutbox({ file: h.file, max, now: () => h.at, log: line => h.logs.push(line),
    delivered: (payload, json) => h.got.push([payload.text, json.id]),
    send: async payload => { h.calls.push(payload); return h.answer(payload); } });
  return h;
}
const down = () => { throw new Error("no answer"); };
const msg = (text, to = "lead:demo") => ({ from: "seat:demo", to, text, kind: "alert" });

test("a taken message leaves nothing behind", async t => {
  const h = box(t), out = h.open();
  h.answer = () => { assert.ok(existsSync(h.file), "on disk before the first try"); return { status: 200, json: { id: 9 } }; };
  assert.equal((await out.post(msg("a"))).status, 200);
  assert.deepEqual(h.got, [["a", 9]]);
  assert.equal(out.owes(), false);
  assert.equal(existsSync(h.file), false);
});

test("without an answer it is sent again with the same id, also by the next runner", async t => {
  const h = box(t);
  h.answer = down;
  const out = h.open();
  assert.equal((await out.post(msg("a"))).status, 0);
  await out.retry();
  assert.equal(h.calls.length, 1, "it pauses first");
  h.at += out.dueIn();
  await out.retry();
  h.answer = () => ({ status: 200, json: { id: 4 } });
  const next = h.open();
  await next.retry();
  assert.equal(h.calls.length, 3);
  assert.equal(new Set(h.calls.map(c => c.requestId)).size, 1);
  assert.deepEqual(h.got, [["a", 4]]);
  assert.equal(next.owes(), false);
});

test("a refusal is final, a busy or broken hub is not", async t => {
  const h = box(t), out = h.open();
  for (const status of [400, 403, 404, 409]) {
    h.answer = () => ({ status, json: { error: "no" } });
    assert.equal((await out.post(msg("refused"))).status, status);
    assert.equal(out.owes(), false);
  }
  for (const status of [429, 500, 503]) {
    h.answer = () => ({ status, json: {} });
    assert.equal((await out.post(msg("later"))).status, 0);
  }
  assert.equal(JSON.parse(readFileSync(h.file, "utf8")).length, 3);
});

test("order holds per reader, and one bad message ends", async t => {
  const h = box(t), out = h.open();
  h.answer = p => p.text.startsWith("parked") ? { status: 500, json: { error: "boom" } } : { status: 200, json: { id: 1 } };
  await out.post(msg("parked"));
  await out.post(msg("recovered"));
  await out.post(msg("other", "all"));
  assert.deepEqual(h.got.map(g => g[0]), ["other"], "recovered does not overtake parked");
  while (out.owes()) { h.at += out.dueIn(); await out.retry(); }
  assert.deepEqual(h.got.map(g => g[0]), ["other", "recovered"]);
  assert.equal(h.calls.filter(c => c.text.startsWith("parked")).length, 10);
  assert.match(h.logs.join("\n"), /gave up .*boom: parked/);
});

test("age and number are bounded, and a late message says when it was written", async t => {
  const h = box(t, { max: 3 }), out = h.open();
  h.answer = down;
  for (const text of ["1", "2", "3", "4"]) await out.post(msg(text));
  assert.deepEqual(JSON.parse(readFileSync(h.file, "utf8")).map(r => r.payload.text), ["2", "3", "4"]);
  h.at += OUTBOX_AGE_MS;
  await out.post(msg("5"));
  h.at += 1;
  h.answer = () => ({ status: 200, json: { id: 1 } });
  h.at += out.dueIn();
  await out.retry();
  assert.deepEqual(h.got.map(g => g[0]), ["5"]);
  h.answer = down;
  const written = new Date(h.at).toISOString();
  await out.post(msg("6"));
  h.answer = () => ({ status: 200, json: { id: 2 } });
  h.at += 10 * 60_000;
  await out.retry();
  assert.equal(h.calls.at(-1).text, `6\n(written ${written}, delivered late)`);
});

test("messages posted at the same time each get their own answer, and a damaged file is no obstacle", async t => {
  const h = box(t);
  writeFileSync(h.file, "{half");
  const out = h.open();
  let id = 0;
  h.answer = () => ({ status: 200, json: { id: ++id } });
  const answers = await Promise.all([out.post(msg("a")), out.post(msg("b"))]);
  assert.deepEqual(answers.map(a => a.json.id), [1, 2]);
  assert.equal(h.calls.length, 2);
});
