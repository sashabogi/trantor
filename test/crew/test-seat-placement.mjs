// #18236: where `trantor up` starts a seat when nobody names a machine, and why.
import assert from "node:assert/strict";
import { test } from "node:test";
import { seatPlacement } from "../../lib/seat-placement.mjs";

const isLocal = machine => ["laptop", "laptop-host"].includes(machine);
const machines = { buildbox: { ssh: "buildbox" }, attic: { ssh: "attic" } };
const place = (given = {}) => seatPlacement({ project: "demo", isLocal, config: { machines }, ...given });
const config = (own, shared) => ({ machines, seatMachine: shared, projects: { demo: { seatMachine: own } } });

test("--machine comes before everything else", () => {
  const rest = { env: { TRANTOR_UP_HERE: "1" }, config: config("attic", "attic"), seatHere: "codex-2" };
  assert.equal(place({ asked: "buildbox", ...rest }).machine, "buildbox");
  for (const name of ["here", "laptop", "laptop-host"]) assert.deepEqual(place({ asked: name, config: config("attic") }), { machine: "", why: "--machine names this machine" });
});

test("a machine that --machine names stays the target even when nobody added it", () => {
  assert.equal(place({ asked: "nosuch" }).machine, "nosuch");
});

test("TRANTOR_UP_HERE=1 comes before the settings", () => {
  assert.deepEqual(place({ env: { TRANTOR_UP_HERE: "1" }, config: config("buildbox", "attic") }), { machine: "", why: "TRANTOR_UP_HERE=1 is set" });
  assert.equal(place({ env: { TRANTOR_UP_HERE: "0" }, config: config("buildbox") }).machine, "buildbox");
});

test("a named seat that already lives here stays here", () => {
  assert.deepEqual(place({ seatHere: "codex-2", config: config("buildbox") }), { machine: "", why: "codex-2 already belongs to this machine" });
});

test("the project's setting comes before the one for all projects", () => {
  assert.deepEqual(place({ config: config("buildbox", "attic") }), { machine: "buildbox", why: "projects.demo.seatMachine is buildbox" });
  assert.deepEqual(place({ config: config("", "attic") }), { machine: "attic", why: "seatMachine is attic" });
  assert.equal(place({ project: "other", config: config("buildbox", "attic") }).machine, "attic");
  assert.equal(place({ config: config("here", "attic") }).machine, "", "a project can opt out of the shared default");
  assert.equal(place({ config: config("laptop-host", "attic") }).machine, "");
});

test("without a default the seat starts here and says so", () => {
  for (const empty of [{}, { machines }, { seatMachine: "", projects: null }, { seatMachine: 7 }]) {
    assert.deepEqual(place({ config: empty }), { machine: "", why: "no default machine is set" });
  }
  assert.equal(place({ project: "constructor", config: { projects: {} } }).machine, "");
});

test("an unknown default is here, with the machine that was meant", () => {
  const unknown = place({ config: config("nosuch", "attic") });
  assert.deepEqual(unknown, { machine: "", meant: "nosuch", why: "projects.demo.seatMachine names nosuch, which is not an added machine" });
  assert.equal(place({ config: { seatMachine: "toString", machines } }).meant, "toString");
});
