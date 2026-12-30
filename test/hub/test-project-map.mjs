// The hub's copy of the project map is a private project thing: the people of that project
// read and write it, a foreign project is refused, an oversize map is refused, and a key
// nobody enrolled hears nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { generate } from "../../lib/identity.mjs";
import { hubWith } from "../lib/access-hub.mjs";

const mapFor = (project, extra = {}) => ({
  schema: "trantor/project-map@1",
  project,
  madeAt: "2026-12-30T00:00:00.000Z",
  commit: "abc1234",
  summary: "A small test map.",
  stats: { files: 1, lines: 10, routes: 0 },
  parts: [{ id: "lib", name: "The library", kind: "library", summary: "Code used across the shop.", files: 1, lines: 10, languages: [], parent: null, changed: 0 }],
  files: [{ path: "lib/a.mjs", part: "lib", name: "The a module", summary: "Does a thing." }],
  links: [], flows: [], recent: [], missing: [],
  ...extra,
});

test("a project's map: its people read and write it, strangers and bigness are refused", async (t) => {
  const hub = await hubWith(t, { seat: ["kim:home", "agent", "write home"], foreign: ["cod:away", "agent", "write away"] });

  assert.equal((await hub.send(hub.seat, "POST", "/project-map", mapFor("home"))).status, 200, "the project's seat writes the map");
  const read = await hub.send(hub.seat, "GET", "/project-map?project=home");
  assert.equal(read.status, 200);
  assert.equal(read.body.map.project, "home", "the same seat reads it back");
  assert.equal((await hub.send(hub.owner, "GET", "/project-map?project=home")).status, 200, "the owner reads it");

  assert.equal((await hub.send(hub.foreign, "GET", "/project-map?project=home")).status, 403, "a foreign seat cannot read it");
  assert.equal((await hub.send(hub.foreign, "POST", "/project-map", mapFor("home"))).status, 403, "a foreign seat cannot overwrite it");
  assert.equal((await hub.send(hub.seat, "POST", "/project-map", mapFor("away"))).status, 403, "the seat cannot push a map for a project it is not in");
  assert.equal((await hub.send(hub.foreign, "POST", "/project-map", mapFor("away"))).status, 200, "the foreign seat writes its own project's map");

  const stranger = generate();
  assert.equal((await hub.send(stranger, "POST", "/project-map", mapFor("home"))).status, 401, "a key nobody enrolled is refused");

  const big = mapFor("home", { padding: "x".repeat(2 * 1024 * 1024 + 10) });
  assert.equal((await hub.send(hub.seat, "POST", "/project-map", big)).status, 413, "a map over the size limit is refused");
});
