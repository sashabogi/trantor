import assert from "node:assert/strict";
import test from "node:test";
import { validateConfigValue } from "../../lib/config-schema.mjs";
import { enrollDoctorRow } from "../../lib/enroll-broker/doctor.mjs";
import { enrollWorld } from "../lib/enroll-world.mjs";

test("the doctor warns where seats can read an owner key", async t => {
  const w = await enrollWorld(t);
  const row = change => enrollDoctorRow({ platform: "linux", seatsCanRun: true, socket: "", ownerKey: true, service: false, ...change });
  assert.deepEqual([(await row({})).level, (await row({})).fix.includes("add-a-machine.md")], ["warn", true]);
  assert.equal(await row({ platform: "darwin" }), null);
  assert.equal(await row({ seatsCanRun: false }), null);
  assert.equal(await row({ ownerKey: false }), null);
  assert.equal((await row({ service: true })).level, "ok");
  assert.equal((await row({ socket: w.socket, ownerKey: false })).level, "ok");
  assert.match((await row({ socket: w.socket })).message, /still holds/);
  await w.stopBroker();
  assert.match((await row({ socket: w.socket, ownerKey: false })).message, /does not answer/);
});

test("the doctor finds a key by itself, and the setting takes only a full path", async t => {
  const w = await enrollWorld(t);
  assert.equal((await enrollDoctorRow({ platform: "linux", seatsCanRun: true, service: false })).level, "ok");
  process.env.AGENT_BUS_DIR = w.ownerBus;
  assert.equal((await enrollDoctorRow({ platform: "linux", seatsCanRun: true, service: false })).level, "warn");
  assert.equal(validateConfigValue("enrollSocket", "/run/trantor-enroll/enroll.sock"), "/run/trantor-enroll/enroll.sock");
  assert.throws(() => validateConfigValue("enrollSocket", "enroll.sock"), /full path/);
});
