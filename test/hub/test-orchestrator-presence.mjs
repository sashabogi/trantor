#!/usr/bin/env node
import assert from "node:assert/strict";
import { orchestratorPresence } from "../../hub/orchestrator.mjs";

const now = 100000;
const onlineMs = 1000;
const read = (peers, machine = "") => orchestratorPresence(peers, "demo", { machine, now, onlineMs });

assert.deepEqual(read({}), { state: "absent", session: "", machine: "", lastSeen: 0 });
assert.deepEqual(read({ seat: { project: "demo", kind: "agent", lastSeen: now } }),
  { state: "absent", session: "", machine: "", lastSeen: 0 });
assert.equal(read({ orch: { project: "demo", kind: "orch", machine: "mac", phase: "working", lastSeen: now } }).state, "running");
assert.equal(read({ orch: { project: "demo", kind: "orch", machine: "mac", phase: "idle", lastSeen: now } }).state, "idle");
assert.deepEqual(read({ old: { project: "demo", kind: "orch", machine: "mac", lastSeen: now - onlineMs } }),
  { state: "absent", session: "old", machine: "mac", lastSeen: now - onlineMs });
const live = read({
  stale: { project: "demo", kind: "orch", machine: "old-mac", lastSeen: now - 5000 },
  live: { project: "demo", kind: "orch", machine: "new-mac", phase: "idle", lastSeen: now - 20 },
});
assert.equal(live.state, "idle");
assert.equal(live.session, "live");
assert.equal(live.machine, "new-mac");
assert.equal(read({
  elsewhere: { project: "demo", kind: "orch", machine: "other", lastSeen: now },
  stopped: { project: "demo", kind: "orch", machine: "mac", lastSeen: now - 5000 },
}, "mac").state, "absent");

console.log("PASS orchestrator presence distinguishes running, idle and absent without hiding a live machine");
