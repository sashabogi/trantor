import assert from "node:assert/strict";
import test from "node:test";
import { knownMachines } from "../../lib/machines.mjs";

test("a machine says which tailnet device it was added as, when that is known", () => {
  const rows = knownMachines({ machines: { studio: { name: "Studio", ssh: "worker@studio", device: "node-1" }, old: { ssh: "old" } } });
  assert.deepEqual(rows, [
    { label: "studio", name: "Studio", ssh: "worker@studio", versions: "", device: "node-1" },
    { label: "old", name: "old", ssh: "old", versions: "" },
  ]);
});
