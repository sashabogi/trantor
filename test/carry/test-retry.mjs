import { cloned, ok, saved, started } from "./_world.mjs";
import { interrupt } from "./_interrupt.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { rmSync } from "node:fs";

test("retry after file installation and before index rename", async () => {
  for (const point of ["install", "index"]) {
    const { laptop: a, desk: b } = cloned(started());
    a.put("README.txt", "incoming"); a.git("commit", "-qam", "next");
    a.put("stage", "keep staged"); a.git("add", "stage");
    await saved(a); await interrupt(b, "", point);
    assert.match(ok(await b.save(), "skipped").message, /interrupted restore/);
    if (point === "index") rmSync(b.at(".git/index.lock"));
    const row = await b.restore();
    assert.ok(["restored", "already"].includes(row.status), row.message);
    assert.equal(b.read("README.txt"), "incoming");
    assert.equal(b.git("show", ":stage"), "keep staged");
    assert.ok(!b.has(".git/index.lock"));
  }
});
