import assert from "node:assert/strict";
import { createEventRuntime } from "../../hub/events.mjs";

const state = { peers: {}, events: [] };
const { touch } = createEventRuntime({
  state, markDirty: () => {}, AUTH_MODE: "off", ONLINE_MS: 60_000,
  canon: project => project,
});
const session = "claude-3:trantor";
const beat = machine => touch(session, undefined, "trantor", undefined, undefined, machine);

beat("Workstation-A");
assert.equal(state.peers[session].machine, "Workstation-A", "preserve the operator's mixed-case label");

for (const machine of [undefined, null, "", "mac.local", "user@mac", "a/b", "mac host", "a".repeat(25), 42]) {
  beat(machine);
  assert.equal(state.peers[session].machine, "Workstation-A", `invalid or absent label ${machine} preserves presence`);
}

for (const machine of ["remotehost", "A", "a".repeat(24)]) {
  beat(machine);
  assert.equal(state.peers[session].machine, machine);
}

touch("new:trantor", undefined, "trantor", undefined, undefined, "mac.local");
assert.equal(state.peers["new:trantor"].machine, undefined, "full hostnames remain excluded");
console.log("PASS machine presence: mixed case, heartbeat preservation, bounds and hostname exclusion");
