import { cloned, ok, saved, started } from "./_world.mjs";
import { interrupt } from "./_interrupt.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, rmSync } from "node:fs";

test("recovery after installation keeps the checkout and offers complete incoming work", async () => {
  for (const point of ["install", "index"]) {
    const { laptop: a, desk: b } = cloned(started());
    a.put("README.txt", "incoming"); a.git("commit", "-qam", "next");
    a.put("stage", "keep staged"); a.git("add", "stage");
    await saved(a); await interrupt(b, "", point);
    const before = b.read("README.txt");
    const recovered = ok(await b.save(), "fresh");
    assert.match(recovered.message, /recover/);
    assert.equal(b.read("README.txt"), before);
    assert.equal(readFileSync(recovered.dir + "/stage", "utf8"), "keep staged");
    const row = await b.restore();
    assert.ok(["restored", "already", "fresh"].includes(row.status), row.message);
    assert.equal(b.read("README.txt"), "incoming");
    if (row.status !== "fresh") assert.equal(b.git("show", ":stage"), "keep staged");
    assert.ok(!b.has(".git/index.lock"));
  }
});
