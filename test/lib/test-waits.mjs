import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { ended, eventually } from "./waits.mjs";

test("eventually answers with the first truthy value and takes a throw as not yet", async () => {
  let calls = 0;
  const got = await eventually(() => { calls++; if (calls === 1) throw new Error("no file"); return calls >= 3 && "here"; }, "the third call");
  assert.equal(got, "here"); assert.equal(calls, 3);
});
test("a wait has to say what it waits for", async () => { await assert.rejects(eventually(() => true), /say what/); });
test("ended resolves for a running and for a finished child", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(3)"]);
  assert.equal(await ended(child), 3); assert.equal(await ended(child), 3);
});
