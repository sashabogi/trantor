// The hub keeps the one-line "short" a part or file carries: a map posted with
// part.short and file.short comes back from GET with both texts unchanged, and a
// short over the 70-character card limit is refused rather than stored.
import assert from "node:assert/strict";
import test from "node:test";
import { hubWith } from "../lib/access-hub.mjs";

const mapFor = (project, extra = {}) => ({
  schema: "trantor/project-map@1",
  project,
  madeAt: "2026-12-30T00:00:00.000Z",
  commit: "abc1234",
  summary: "A small test map.",
  stats: { files: 1, lines: 10, routes: 0 },
  parts: [{ id: "lib", name: "The library", kind: "library", summary: "Code used across the shop.", short: "Helpers every part of the shop uses.", files: 1, lines: 10, languages: [], parent: null, changed: 0 }],
  files: [{ path: "lib/a.mjs", part: "lib", name: "The a module", summary: "Does a thing.", short: "The one thing a.mjs does, plainly." }],
  links: [], flows: [], recent: [], missing: [],
  ...extra,
});

test("part.short and file.short survive the hub's POST and GET unchanged", async (t) => {
  const hub = await hubWith(t, { seat: ["kim:home", "agent", "write home"] });
  const posted = mapFor("home");

  assert.equal((await hub.send(hub.seat, "POST", "/project-map", posted)).status, 200, "the seat posts the map");
  const read = await hub.send(hub.seat, "GET", "/project-map?project=home");
  assert.equal(read.status, 200);
  assert.equal(read.body.map.parts[0].short, posted.parts[0].short, "the part's short text comes back as posted");
  assert.equal(read.body.map.files[0].short, posted.files[0].short, "the file's short text comes back as posted");

  const noShort = mapFor("home", { parts: [{ ...posted.parts[0], short: undefined }], files: [{ ...posted.files[0], short: undefined }] });
  assert.equal((await hub.send(hub.seat, "POST", "/project-map", noShort)).status, 200, "a map without shorts still posts");
  const readBack = await hub.send(hub.seat, "GET", "/project-map?project=home");
  assert.equal(readBack.body.map.parts[0].short, undefined, "short stays absent when it was never sent");

  const tooLong = mapFor("home", { parts: [{ ...posted.parts[0], short: "x".repeat(71) }] });
  assert.equal((await hub.send(hub.seat, "POST", "/project-map", tooLong)).status, 400, "a short over 70 characters is refused");
});
