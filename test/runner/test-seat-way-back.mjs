// #17932: a seat name also works without its record: under 0.18.253, or on another machine. Coming back must lose no
// contract and repeat no finished one. A record that cannot be read is said aloud, and a newer one is left alone.
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { morePolls } from "../lib/drill-waits.mjs";
import { seatDrill } from "../lib/seat-drill.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { ended } from "../lib/waits.mjs";

const read = path => JSON.parse(readFileSync(path, "utf8"));
let failed = 0;
async function check(name, body, hubFor = () => startTestHub({ env: { RELAY_STORE: "json" } })) {
  const hub = await hubFor();
  const seat = seatDrill("way-back-drill", hub.base);
  try { await body(seat, hub); console.log(`  PASS  ${name}`); }
  catch (error) { failed++; console.log(`  FAIL  ${name}: ${error.message}`); }
  finally { await seat.end(); await hub.stop(); }
}
/// One finished contract, then the runner is gone.
async function workedOnce(seat) {
  seat.start();
  await seat.idle();
  await seat.send("own-0");
  await seat.until(() => seat.saw("own-0") && /parked — waiting for the next message/.test(seat.runner.output), "the first contract to be finished");
  await seat.stop();
}
/// One contract whose turn failed, so the seat still holds it when its runner is gone.
async function heldOne(seat, text) {
  seat.failing(true);
  seat.start({ TRANTOR_RETRY_MS: "600000" });
  await seat.idle();
  const { id } = await seat.send(text);
  await seat.until(() => seat.saw(text) && read(seat.file("seat-state")).attempts.fails === 1, "the failed turn to be saved");
  await seat.stop();
  seat.failing(false);
  return id;
}
/// What another runner of this name leaves on the hub: its start, what it was handed, and its receipts.
const otherStarts = seat => seat.post("/send", { from: seat.session, to: "all", kind: "status", text: "codex reporting — ready for a contract" });
async function otherFinishes(seat, since, ids, more = {}) {
  const { messages } = await seat.get(`/poll?session=${seat.session}&since=${since}&wait=0`);
  for (const id of ids) {
    assert.ok(messages.some(m => m.id === id), "the other runner was handed the message");
    await seat.post("/send", { from: seat.session, to: seat.sender, ...more, re: id, kind: "receipt", text: `✅ done on ${seat.session} (exit 0, 4s) · asked: "x" · check the board card and the files for what changed` });
  }
}
const comesBack = async (seat, last) => {
  seat.start();
  await seat.idle();
  await seat.send(last);
  await seat.until(() => seat.saw(last), "the message sent after the return to run");
};

await check("0.18.253 finds the queue, the question and the position in the files it reads", async seat => {
  const id = await heldOne(seat, "held-1");
  const pending = read(seat.file("pending"));
  assert.deepEqual([pending.wake.map(m => m.id), pending.ask, pending.askTo, Number.isFinite(pending.cursor)], [[id], 0, "", true]);
});

await check("what 0.18.253 finished in between does not run again, what came later does", async seat => {
  await workedOnce(seat);
  const { cursor } = read(seat.file("seat-state"));
  const first = await seat.send("old-1"), second = await seat.send("old-2");
  await otherStarts(seat);
  await otherFinishes(seat, cursor, [second.id]);   // both in one turn, so only the newest is answered
  assert.ok(first.id < second.id);
  rmSync(seat.file("pending"));                      // that release removes its file when nothing is owed
  await seat.send("while-down-3");
  await comesBack(seat, "after-4");
  assert.deepEqual(["own-0", "old-1", "old-2", "while-down-3"].map(seat.saw), [1, 0, 0, 1], seat.runner.output.slice(-2500));
});

await check("the queue 0.18.253 leaves behind replaces the one in the record", async seat => {
  await heldOne(seat, "finished-there-1");
  const { id } = await seat.send("held-there-2");
  const later = { id, from: seat.sender, to: seat.session, project: "way-back-drill", text: "held-there-2", ts: Date.now() };
  writeFileSync(seat.file("pending"), JSON.stringify({ persona: "codex", agent: "codex", project: "way-back-drill", ts: Date.now(), cursor: id, wake: [later], bcast: [], seen: [], ask: 0, askTo: "" }));
  await comesBack(seat, "after-3");
  assert.deepEqual([seat.saw("finished-there-1"), seat.saw("held-there-2")], [1, 1]);
});

await check("what this seat finished on another machine does not run again, what nobody saw does", async seat => {
  await workedOnce(seat);
  await seat.send("nobody-saw-1");
  await seat.get(`/inbox?session=${seat.session}&since=0`);   // a first start elsewhere begins at the newest message
  await otherStarts(seat);
  const start = (await seat.get(`/peer?session=${seat.session}`)).deliveredUpTo;
  await seat.send("there-2");
  const last = await seat.send("there-3");
  await otherFinishes(seat, start, [last.id]);
  await comesBack(seat, "after-4");
  assert.deepEqual(["own-0", "nobody-saw-1", "there-2", "there-3"].map(seat.saw), [1, 1, 0, 0], seat.runner.output.slice(-2500));
});

await check("a receipt names every message of its turn", async seat => {
  await workedOnce(seat);
  const ids = [];
  for (const name of ["batch-1", "batch-2", "batch-3"]) ids.push((await seat.send(name)).id);
  seat.start();
  const receipt = await seat.until(async () => (await seat.get("/events?type=message&limit=500")).events.find(e => e.by === seat.session && e.re >= ids[0]), "the receipt of the batch");
  assert.deepEqual([receipt.re, receipt.covers], [ids[2], ids]);
});

await check("a runner killed at its start still knows that an older one finished the queue", async seat => {
  await workedOnce(seat);
  const { cursor } = read(seat.file("seat-state"));
  await seat.send("old-1");
  const { id } = await seat.send("old-2");
  await otherStarts(seat);
  await otherFinishes(seat, cursor, [id]);
  rmSync(seat.file("pending"));
  seat.hold("finish kickoff");
  seat.start();
  await seat.until(() => seat.turns().length === 3, "the kickoff turn to be under way");
  const stopped = seat.stop();
  seat.letGo();   // the CLI outlives its runner and keeps the output open
  await stopped;
  await comesBack(seat, "after-3");
  assert.deepEqual([seat.saw("old-1"), seat.saw("old-2")], [0, 0]);
});

await check("a contract and its cancel, both sent while the seat is down, buy no turn", async seat => {
  await workedOnce(seat);
  const { id } = await seat.send("cancelled-1");
  await seat.send("cancel", { re: id });
  await comesBack(seat, "after-2");
  assert.equal(seat.saw("cancelled-1"), 0);
  assert.equal(seat.turns().filter(prompt => /\]: cancel/.test(prompt)).length, 0);
});

for (const release of ["another machine", "0.18.253"]) {
  await check(`a cancel that ${release} handled under this name stays handled`, async seat => {
    await workedOnce(seat);
    const { cursor } = read(seat.file("seat-state"));
    await otherStarts(seat);
    const { id } = await seat.send("cancelled-1");
    await seat.send("cancel", { re: id });
    await otherFinishes(seat, cursor, []);
    if (release === "0.18.253") rmSync(seat.file("pending"));
    await comesBack(seat, "after-2");
    assert.equal(seat.saw("cancelled-1"), 0);
  });
}

await check("a cancel sent while the seat is down ends the contract it holds", async seat => {
  const id = await heldOne(seat, "held-1");
  await seat.send("cancel", { re: id });
  await comesBack(seat, "after-2");
  assert.equal(seat.saw("held-1"), 1, "only the failed turn before the stop");
});

await check("a cancel sent during a turn reaches the messages queued behind it", async seat => {
  await workedOnce(seat);
  const ids = [];
  for (let n = 10; n < 22; n++) ids.push((await seat.send(`queued-${n}`)).id);
  seat.hold("queued-10");
  seat.start();
  await seat.until(() => seat.saw("queued-10"), "the first ten to be under way");
  await seat.send("cancel", { re: ids[11] });
  seat.letGo();
  await seat.send("after-all");
  await seat.until(() => seat.saw("after-all"), "the last message to run");
  assert.deepEqual([seat.saw("queued-20"), seat.saw("queued-21")], [1, 0]);
});

await check("a contract that waits is not hidden by later work of a machine that began after it", async seat => {
  await workedOnce(seat);
  const { cursor } = read(seat.file("seat-state"));
  await otherStarts(seat);
  const old = await seat.send("old-1");
  await otherFinishes(seat, cursor, [old.id]);
  rmSync(seat.file("pending"));
  await seat.send("waits-2");
  await seat.get(`/inbox?session=${seat.session}&since=0`);
  await otherStarts(seat);
  const start = (await seat.get(`/peer?session=${seat.session}`)).deliveredUpTo;
  const { id } = await seat.send("there-3");
  await otherFinishes(seat, start, [id]);
  await comesBack(seat, "after-4");
  assert.deepEqual(["old-1", "waits-2", "there-3"].map(seat.saw), [0, 1, 0]);
});

await check("a parked answer from elsewhere is not taken for finished work", async seat => {
  await workedOnce(seat);
  const { cursor } = read(seat.file("seat-state"));
  const { id } = await seat.send("parked-there-1");
  await otherStarts(seat);
  await seat.get(`/poll?session=${seat.session}&since=${cursor}&wait=0`);
  await seat.post("/send", { from: seat.session, to: seat.sender, re: id, kind: "receipt", text: `${seat.session} parked (exhausted), reset unknown; contract held for delivery.` });
  await comesBack(seat, "after-2");
  assert.equal(seat.saw("parked-there-1"), 1);
});

await check("more than ten waiting messages run in order, ten a turn, and none is dropped", async seat => {
  await workedOnce(seat);
  const names = Array.from({ length: 53 }, (_, n) => `waiting-${String(n).padStart(2, "0")}`);
  for (const name of names) await seat.send(name);
  const before = seat.turns().length;
  await comesBack(seat, "after-all");
  assert.deepEqual(names.filter(name => seat.saw(name) !== 1), []);
  assert.deepEqual(seat.turns().slice(before).flatMap(prompt => prompt.match(/waiting-\d\d/g) || []).filter((n, i, all) => all.indexOf(n) === i), names);
  assert.ok(seat.turns().slice(before).every(prompt => new Set(prompt.match(/waiting-\d\d/g)).size <= 10));
});

for (const [what, damage] of [["half a record", text => text.slice(0, text.length >> 1)], ["an empty record", () => ""]]) {
  await check(`${what} is kept aside, said on the bus, and its work comes from the copy`, async seat => {
    await heldOne(seat, "held-1");
    const bad = damage(readFileSync(seat.file("seat-state"), "utf8"));
    writeFileSync(seat.file("seat-state"), bad);
    await comesBack(seat, "after-2");
    assert.equal(readFileSync(`${seat.file("seat-state")}.unreadable`, "utf8"), bad);
    assert.equal(seat.saw("held-1"), 2, "once failed, once done");
    const said = (await seat.get("/recent?limit=100")).messages.filter(m => m.from === seat.session && /reporting —/.test(m.text)).at(-1).text;
    assert.match(said, /could not be read.*1 message recovered/);
    assert.doesNotMatch(said, /ready for a contract/);
  });
}

await check("a damaged record without a copy starts after the last message this seat was handed", async seat => {
  await workedOnce(seat);
  writeFileSync(seat.file("seat-state"), "{");
  rmSync(seat.file("pending"));
  await seat.send("while-down-1");
  await comesBack(seat, "after-2");
  assert.deepEqual(["own-0", "while-down-1"].map(seat.saw), [1, 1]);
});

await check("a record from a newer release is refused and stays as it was", async seat => {
  await workedOnce(seat);
  const newer = JSON.stringify({ ...read(seat.file("seat-state")), v: 2, queue: [{ id: 9 }] });
  writeFileSync(seat.file("seat-state"), newer);
  await seat.send("while-down-1");
  assert.equal(await ended(seat.start()), 1);
  assert.equal(readFileSync(seat.file("seat-state"), "utf8"), newer);
  assert.equal(seat.saw("while-down-1"), 0);
  const said = (await seat.get("/recent?limit=100")).messages.filter(m => m.from === seat.session && /did not start/.test(m.text));
  assert.equal(said.length, 1);
  assert.match(said[0].text, /newer Trantor.*Nothing was changed/);
});

await check("a release restart held up by a full disk happens once there is room", async seat => {
  const install = join(seat.root, "install");
  mkdirSync(install);
  seat.install(install, "1.0.0");
  seat.start();
  await seat.idle();
  // Writing over a folder fails like a full disk does, also for root.
  const blocked = join(seat.bus, `.${seat.file("pending").split("/").at(-1)}.${seat.runner.pid}.tmp`);
  mkdirSync(blocked);
  seat.install(install, "1.1.0");
  await seat.send("poke-1");
  await seat.until(() => /waits until this seat's record can be saved/.test(seat.runner.output), "the restart to be held");
  assert.ok(!/runner restarted onto/.test(seat.runner.output));
  rmSync(blocked, { recursive: true });
  await seat.send("poke-2");
  await seat.until(() => /runner restarted onto 1\.1\.0/.test(seat.runner.output), "the restart after there is room");
  await seat.until(() => seat.saw("poke-2"), "the message to run");
});

/// A hub that refuses everything until `open`, then answers like the real one behind it.
async function refusingHub() {
  const real = await startTestHub({ env: { RELAY_STORE: "json" } });
  const state = { open: false, status: 403, closed: /^\/never/, polls: 0 };
  const front = http.createServer((req, res) => {
    const parts = [];
    req.on("data", part => parts.push(part));
    req.on("end", async () => {
      if (req.url.startsWith("/poll")) state.polls++;
      if (!state.open && !state.status) return res.destroy();
      if (!(state.open || (state.healthy && req.url === "/health")) || state.closed.test(req.url)) { res.writeHead(state.status || 403, { "content-type": "application/json" }); return res.end('{"error":"forbidden"}'); }
      const gone = new AbortController();
      res.on("close", () => gone.abort());   // a poll must not live on behind a runner that is dead
      const answer = await fetch(real.base + req.url, { signal: gone.signal, method: req.method, headers: { "content-type": "application/json" }, body: req.method === "POST" ? Buffer.concat(parts) : undefined }).catch(() => null);
      if (!answer) return res.destroy();
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(await answer.text().catch(() => ""));
    });
  });
  await new Promise(listening => front.listen(0, "127.0.0.1", listening));
  return { base: `http://127.0.0.1:${front.address().port}`, real, state,
    async stop() { front.closeAllConnections(); await new Promise(closed => front.close(closed)); await real.stop(); } };
}
const behind = (hub, seat, text) => fetch(`${hub.real.base}/send`, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ from: seat.sender, to: seat.session, project: "way-back-drill", text }) });
for (const [how, status, healthy] of [["cannot be reached", 0], ["answers 503", 503], ["is well but answers 429 to the rest", 429, true]]) {
  await check(`finished work does not run again when the hub ${how} at the start`, async (seat, hub) => {
    hub.state.open = true;
    await workedOnce(seat);
    const { cursor } = read(seat.file("seat-state"));
    const { id } = await seat.send("there-1");
    await otherStarts(seat);
    await otherFinishes(seat, cursor, [id]);
    Object.assign(hub.state, { open: false, status, healthy });
    seat.start();
    await seat.until(() => seat.runner.output.split("retrying in 5s").length > 4, "four tries without a hub");
    hub.state.open = true;
    await seat.until(() => /already finished by this seat/.test(seat.runner.output), "the hub to say what is finished");
    await behind(hub, seat, "after-2");
    await seat.until(() => seat.saw("after-2"), "the message sent after the outage to run");
    assert.equal(seat.saw("there-1"), 0);
  }, refusingHub);
}
await check("work held at the start waits for the hub, and a cancel it has wins", async (seat, hub) => {
  hub.state.open = true;
  const id = await heldOne(seat, "held-1");
  await seat.send("cancel", { re: id });
  hub.state.open = false;
  seat.start();
  await seat.until(() => /retrying in 5s/.test(seat.runner.output), "the runner to notice the refusal");
  hub.state.open = true;
  await seat.until(() => /dropped 1 owed contract/.test(seat.runner.output), "the cancel to count");
  assert.equal(seat.saw("held-1"), 1, "only the failed turn before the stop");
}, refusingHub);
await check("a sender whose ledger is closed to the seat gets no work twice", async (seat, hub) => {
  Object.assign(hub.state, { open: true, closed: /^\/contracts/ });
  await workedOnce(seat);
  const { cursor } = read(seat.file("seat-state"));
  const first = await seat.send("there-1"), last = await seat.send("there-2");
  await otherStarts(seat);
  await otherFinishes(seat, cursor, [last.id], { covers: [first.id, last.id] });
  await seat.send("nobody-saw-3");
  await comesBack(seat, "after-4");
  assert.deepEqual(["there-1", "there-2", "nobody-saw-3"].map(seat.saw), [0, 0, 1]);
}, refusingHub);
await check("a refused first start saves no position and never runs the history", async (seat, hub) => {
  await behind(hub, seat, "history-1");
  seat.start();
  await seat.until(() => /retrying in 5s/.test(seat.runner.output), "the runner to notice the refusal");
  assert.equal(read(seat.file("seat-state")).cursor, null);
  hub.state.open = true;
  await morePolls(seat.runner, () => hub.state.polls, 1);
  await behind(hub, seat, "new-2");
  await seat.until(() => seat.saw("new-2"), "the first message after the hub opened to run");
  assert.equal(seat.saw("history-1"), 0);
  assert.ok(existsSync(seat.file("seat-state")) && readdirSync(seat.bus).every(name => !name.endsWith(".unreadable")));
}, refusingHub);

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exitCode = failed ? 1 : 0;
