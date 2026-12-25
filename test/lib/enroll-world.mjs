// A hub with an owner, the enrolment service in this process, and a seat account that only knows the socket.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBroker } from "../../lib/enroll-broker/server.mjs";
import { ensureEnrolled } from "../../lib/enroll.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { scrubIdentityEnv } from "../drill-env.mjs";
import { shortSocketDir } from "./socket-dir.mjs";
import { startTestHub } from "./test-hub.mjs";

// A hub or a name from the shell that runs the tests must not get in.
scrubIdentityEnv();

export const seatKey = (name, kind = "agent") => ({ name, kind, ...generate() });

/// A bus folder with its own key files. The library finds it through AGENT_BUS_DIR.
export function account(dir, name, config, keys = []) {
  const bus = join(dir, name);
  mkdirSync(join(bus, "keys"), { recursive: true });
  for (const key of keys) writeFileSync(join(bus, "keys", key.name + ".json"), JSON.stringify(key), { mode: 0o600 });
  writeFileSync(join(bus, "config.json"), JSON.stringify(config));
  return bus;
}

export async function enrollWorld(t, { broker: overrides = {}, hubEnv = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "enroll-world-"));
  const sockets = shortSocketDir("enroll-");
  chmodSync(sockets, 0o750);
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "invite", RELAY_BOOTSTRAP_TOKEN: "first-owner", ...hubEnv } });
  const owner = seatKey("sam", "human"), socket = join(sockets, "enroll.sock"), log = [];
  const call = async (identity, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const answer = await fetch(hub.base + path, { method, body, headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
    return { status: answer.status, body: await answer.json() };
  };
  await call(owner, "POST", "/enroll", { name: "sam", kind: "human", token: "first-owner" });
  const ownerBus = account(dir, "owner-bus", {}, [owner]);
  const seatBus = account(dir, "seat-bus", { enrollSocket: socket });
  const settings = { owner: "sam", hubs: { demo: hub.base, other: hub.base }, seats: [], socket, state: join(dir, "state"), keys: join(ownerBus, "keys"), ...overrides };
  mkdirSync(settings.state, { recursive: true });
  let broker = createBroker(settings, { log: line => log.push(line) });
  await broker.listen();
  const before = process.env.AGENT_BUS_DIR;
  process.env.AGENT_BUS_DIR = seatBus;
  t.after(async () => {
    if (before === undefined) delete process.env.AGENT_BUS_DIR; else process.env.AGENT_BUS_DIR = before;
    await broker.close();
    await hub.stop();
    for (const path of [dir, sockets]) rmSync(path, { recursive: true, force: true });
  });
  return {
    dir, hub, owner, ownerBus, seatBus, socket, log, call, settings,
    enroll: (key, project = "demo", options) => ensureEnrolled(hub.base, key, project, options),
    // What another machine does whose account does hold the owner's key.
    async takeAsOwner(key, project = "demo", role = "write") {
      const invite = await call(owner, "POST", "/invite", { scopes: [{ project, role }], kind: "agent", name: key.name, replace: true, ttlSec: 60 });
      return call(key, "POST", "/enroll", { name: key.name, kind: "agent", token: invite.body.token });
    },
    held: async key => (await call(key, "POST", "/enroll", { name: key.name, kind: key.kind })).body,
    async restartBroker() {
      await broker.close();
      broker = createBroker(settings, { log: line => log.push(line) });
      await broker.listen();
    },
    stopBroker: () => broker.close(),
  };
}
