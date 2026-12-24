// #17932: what a model or a person writes never ends, cancels or hides work. Only the runner's own mark finishes a
// contract, and only a cancel that says so in its kind, or is that one word, cancels one.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { seatDrill } from "../lib/seat-drill.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

let failed = 0;
async function check(name, body) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const hub = await startTestHub({ env: { RELAY_STORE: "json" } });
  const seat = seatDrill("wording-drill", hub.base);
  try { await body(seat); console.log(`  PASS  ${name}`); }
  catch (error) { failed++; console.log(`  FAIL  ${name}: ${error.message}`); }
  finally { await seat.end(); await hub.stop(); }
}
/// The seat holds a contract whose turn failed; `meanwhile` happens before its runner is back.
async function heldThen(seat, meanwhile) {
  seat.failing(true);
  seat.start({ TRANTOR_RETRY_MS: "600000" });
  await seat.idle();
  const { id } = await seat.send("held-1");
  await seat.until(() => seat.saw("held-1") && JSON.parse(readFileSync(seat.file("seat-state"), "utf8")).attempts.fails === 1, "the failed turn to be saved");
  await seat.stop();
  seat.failing(false);
  await meanwhile(id);
  seat.start();
  await seat.idle();
  await seat.send("after-2");
  await seat.until(() => seat.saw("after-2"), "the next message to run");
}

for (const text of ["⛔ #55: blocked, I need the design file first", "⚠ #55: half done, the API key is missing", "codex did not do the migration, waiting for you",
  "✅ done on codex:wording-drill (exit 0, 4s) · asked: \"held-1\""]) {
  await check(`a contract stays owed after the model wrote: ${text.slice(0, 24)}`, async seat => {
    await heldThen(seat, re => seat.post("/send", { from: seat.session, to: seat.sender, re, text }));
    assert.equal(seat.saw("held-1"), 2, "once failed, once done");
  });
}

for (const receipt of [{ text: "a report in new words", done: true }, { text: "✅ done on codex:wording-drill (exit 0, 4s) · asked: \"x\"" }]) {
  await check(`a receipt ${receipt.done ? "with the runner's mark" : "of a release without the mark"} finishes it`, async seat => {
    await heldThen(seat, re => seat.post("/send", { from: seat.session, to: seat.sender, re, kind: "receipt", ...receipt }));
    assert.equal(seat.saw("held-1"), 1, "only the failed turn");
  });
}
await check("a receipt that parks it does not finish it", async seat => {
  await heldThen(seat, re => seat.post("/send", { from: seat.session, to: seat.sender, re, kind: "receipt", text: "⛔ #55: over its token budget" }));
  assert.equal(seat.saw("held-1"), 2);
});

await check("a correction that begins with Cancel reaches the seat with its contract", async seat => {
  await heldThen(seat, re => seat.send("Cancel the timer on unmount too, everything else as written", { re }));
  assert.deepEqual([seat.saw("held-1"), seat.saw("Cancel the timer")], [2, 1]);
});
await check("a cancel takes its contract, not the other replies to it", async seat => {
  await heldThen(seat, async re => {
    await seat.send("the footer is a separate matter, please look at it", { re });
    await seat.send("cancel: kimi has it", { re, kind: "cancel" });
  });
  assert.deepEqual([seat.saw("held-1"), seat.saw("the footer is"), seat.saw("kimi has it")], [1, 1, 0]);
});
await check("a call to everyone that reads like a runner's status still calls the seat", async seat => {
  seat.start();
  await seat.idle();
  await seat.send("✅ kimi:wording-drill recovered, but @codex take over #55", { to: "all" });
  await seat.send("after-2");
  await seat.until(() => seat.saw("after-2"), "the next message to run");
  assert.equal(seat.saw("take over #55"), 1);
});
await check("the runner marks its own receipt, and only that is recorded as finished", async seat => {
  seat.start();
  await seat.idle();
  const { id } = await seat.send("work-1");
  const event = await seat.until(async () => (await seat.get("/events?type=message&limit=200")).events.find(e => e.by === seat.session && e.re === id), "the receipt");
  assert.equal(event.done, true);
});

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exitCode = failed ? 1 : 0;
