// Real maps round-trip the hub whole: the shop fixture (an "outside" part with null
// files/lines, as map-data-agreement.md point 3 allows) and a real 124-file map of this
// repo made by codex-27's engine are posted to a private hub and read back unchanged.
// A 3,000-file map is built from the real file entries to weigh it against the 2 MiB cap.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hubWith } from "../lib/access-hub.mjs";

const HERE = dirname(new URL(import.meta.url).pathname);
const load = (name) => JSON.parse(readFileSync(join(HERE, "../fixtures", name), "utf8"));
const MAX_MAP_BYTES = 2 * 1024 * 1024;

// A 3,000-file map: real entries, paths made unique, same text sizes as the real map.
const bigMap = (from, count) => {
  const map = JSON.parse(JSON.stringify(from));
  map.project = "map-big";
  map.files = Array.from({ length: count }, (_, i) => ({
    ...from.files[i % from.files.length],
    path: `lib/area${i % 40}/mod${String(i).padStart(4, "0")}.mjs`,
  }));
  map.stats = { ...from.stats, files: count };
  return map;
};

test("real maps post whole and come back whole; a 3,000-file map fits the limit", async (t) => {
  const hub = await hubWith(t, { seat: ["kim:maps", "agent", "write example-shop", "write map-review", "write map-big"] });

  for (const name of ["project-map.json", "project-map-real.json"]) {
    const map = load(name);
    assert.equal((await hub.send(hub.seat, "POST", "/project-map", map)).status, 200, `${name} posts`);
    const read = await hub.send(hub.seat, "GET", `/project-map?project=${map.project}`);
    assert.equal(read.status, 200);
    assert.deepEqual(read.body.map, map, `${name} reads back whole, nothing dropped or renamed`);
  }

  const outside = load("project-map.json").parts.find((p) => p.kind === "outside");
  assert.equal(outside.files, null, "the fixture really carries an outside part with null files");

  const big = bigMap(load("project-map-real.json"), 3000);
  const bytes = JSON.stringify(big).length;
  assert.ok(bytes < MAX_MAP_BYTES, `a 3,000-file map weighs ${bytes} bytes, under the ${MAX_MAP_BYTES} cap`);
  assert.equal((await hub.send(hub.seat, "POST", "/project-map", big)).status, 200, "the 3,000-file map passes the limit");
  const bigRead = await hub.send(hub.seat, "GET", "/project-map?project=map-big");
  assert.deepEqual(bigRead.body.map, big, "the big map reads back whole");
  console.log(`3,000-file map: ${bytes} bytes (${(bytes / 1024).toFixed(0)} KiB), passes the 2 MiB limit`);
});
