// An account behind the enrolment service reads the project's seats without a person's key (#18255).
import assert from "node:assert/strict";
import test from "node:test";
import { remoteOccupied } from "../../bin/crew/remote-up.mjs";
import { projectSigner } from "../../lib/enroll.mjs";
import { enrollWorld, seatKey } from "../lib/enroll-world.mjs";

test("trantor up reads the taken names with a key of the account, which has no more rights than a seat", async t => {
  const w = await enrollWorld(t);
  const seat = seatKey("codex:demo");
  await w.enroll(seat);
  await w.call(seat, "POST", "/register", { session: "codex:demo", project: "demo", kind: "agent" });
  const names = await remoteOccupied({ hub: w.hub.base, project: "demo", env: {} });
  assert.deepEqual(names.filter(name => name !== "crew"), ["codex"]);
  const signer = await projectSigner(w.hub.base, "demo");
  assert.match(signer.name, /^crew-[a-f0-9]{12}:demo$/);
  assert.deepEqual((await w.held(signer)).scopes, [{ project: "demo", role: "write" }]);
  assert.equal((await w.call(signer, "POST", "/invite", { scopes: [{ project: "demo", role: "write" }] })).status, 403);
});

test("a project outside the service's list says so", async t => {
  const w = await enrollWorld(t);
  await assert.rejects(projectSigner(w.hub.base, "secret"), /enrollment service is not set up for this project \(service-project\)/);
});
