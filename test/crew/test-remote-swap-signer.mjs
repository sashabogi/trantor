// #14856: the remote half of a swap (`trantor swap` over ssh, TRANTOR_SWAP_HERE=1) signed as the
// machine's host key, which an invite-only hub never enrolled, so the roster read got 401 unknown
// identity. It must sign as the local human key the hub accepts, and the replacement runner must
// keep its own session. Real enforce hub, invite-only enrolment, no tofu.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadOrCreate } from "../../lib/identity.mjs";
import { hostId } from "../../lib/project.mjs";
import { sfetchJson } from "../../lib/signed-fetch.mjs";
import { performSwap, swapRuntime, swapSigner } from "../../bin/crew/swap.mjs";
import { unregisterSeat } from "../../bin/crew/state.mjs";
import { unregisterSwapStage } from "../../bin/crew/stage.mjs";
import { signedGet, signedPost } from "../../hooks/lib/api.mjs";
import { scrubIdentityEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

scrubIdentityEnv();
const root = resolve(".agent-bus-out");
mkdirSync(root, { recursive: true });
const dir = mkdtempSync(join(root, "remote-swap-signer-"));
const project = "remote-swap-signer";
const BOOTSTRAP = "b".repeat(32);
Object.assign(process.env, { HOME: dir, AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_PROJECT: project });
delete process.env.RELAY_SESSION;
delete process.env.RELAY_AGENT;
const hub = await startTestHub({ dir, env: { AGENT_BUS_DIR: process.env.AGENT_BUS_DIR, RELAY_AUTH: "enforce", RELAY_ENROLL: "invite", RELAY_BOOTSTRAP_TOKEN: BOOTSTRAP } });
process.env.RELAY_URL = hub.base;
mkdirSync(process.env.AGENT_BUS_DIR, { recursive: true });
writeFileSync(join(process.env.AGENT_BUS_DIR, "config.json"), JSON.stringify({ hub: hub.base }));

async function post(identity, path, payload) {
  const response = await sfetchJson(hub.base + path, { identity, payload });
  return { status: response.status, body: await response.json() };
}
// The hub's global owner. Its LOCAL record is kind agent, so it is not a human candidate here:
// the swap must find the project-scoped human key, the way a crew machine holds one.
const admin = loadOrCreate("hub-admin", "agent");
async function invite(name, kind, scopes = [{ project, role: "write" }]) {
  const identity = loadOrCreate(name, kind);
  const minted = await post(admin, "/invite", { kind, scopes });
  assert.equal(minted.status, 200, JSON.stringify(minted.body));
  assert.equal((await post(identity, "/enroll", { name, kind, token: minted.body.token })).status, 200);
  return identity;
}
async function seat(name) {
  const identity = await invite(name, "agent");
  assert.equal((await post(identity, "/register", { session: name, project, kind: "agent" })).status, 200);
  return identity;
}

let checks = 0;
const pass = message => { checks++; console.log(`PASS ${message}`); };
try {
  assert.equal((await post(admin, "/enroll", { name: "hub-admin", kind: "human", token: BOOTSTRAP })).status, 200);
  await invite("crew-human", "human");
  await seat(`old:${project}`);
  const hostKey = `${hostId()}:${project}`;

  const bare = await signedGet(`${hub.base}/peers?project=${project}`, { project });
  assert.equal(bare.status, 401);
  assert.equal(bare.json?.error, "unknown identity");
  pass(`the unenrolled host key ${hostKey} is refused: 401 unknown identity (the remotehost failure)`);

  const env = { TRANTOR_SWAP_HERE: "1" };
  const ctx = { home: dir, project, hub: hub.base, seatDir: join(dir, "seats"), statePath: join(dir, "windows"), env };
  const signer = await swapSigner(ctx);
  assert.equal(signer, "crew-human");
  assert.equal(await swapSigner({ ...ctx, env: { ...env, RELAY_SESSION: `orch:${project}` } }), "");
  assert.equal(await swapSigner({ ...ctx, env: {} }), "");
  pass("a remote swap with no seat session resolves the enrolled human key; a seat session or a local swap keeps its signer");

  const spawned = [];
  let stageSession = "";
  let joining = null;
  // The real runtime.start hands the staged context to spawn and returns; the fake replacement
  // joins the bus the way awaitSwapRelease does (enroll, register, write .ready).
  const spawn = (staged, spec) => {
    spawned.push({ env: { ...staged.env }, persona: spec.persona });
    stageSession = `${staged.swap.label}:${project}`;
    joining = seat(stageSession).then(() => writeFileSync(`${staged.swap.path}.ready`, JSON.stringify({ pid: process.pid, session: stageSession })));
  };
  const lifecycle = runtime => ({ ...runtime, validate: async () => ({ agent: "kimi", model: "k2" }), freeze() {}, resume() {}, stop() {},
    start: async (spec, stage) => { await runtime.start(spec, stage); await joining; },
    release: async () => unregisterSwapStage(hub.base, project, stageSession) });
  const options = { from: "old", agent: "kimi" };

  let clock = 0;
  const unsigned = await performSwap(ctx, options, lifecycle(swapRuntime(ctx, {}, spawn, { now: () => clock, pause: async () => { clock = 30001; } })));
  assert.equal(unsigned.ok, false);
  assert.match(unsigned.reason, /status=401 reason=unknown identity/);
  pass("without the resolved signer the swap still fails at ready() with 401 (the regression this card fixes)");

  const swapped = await performSwap(ctx, options, lifecycle(swapRuntime(ctx, {}, spawn, { session: signer })));
  assert.equal(swapped.ok, true, swapped.reason);
  pass("with the human signer the remote swap passes the ready() roster read and the contract transfer");

  assert.ok(spawned.length >= 2);
  for (const run of spawned) {
    assert.notEqual(run.env.RELAY_SESSION, signer);
    assert.equal(run.env.RELAY_SESSION, undefined);
  }
  assert.equal(process.env.RELAY_SESSION, undefined);
  pass("the signer never reaches the replacement runner's environment or this process's");

  const direct = await signedPost(`${hub.base}/unregister`, { session: `old:${project}`, project }, { project, session: signer });
  assert.equal(direct.status, 403);
  const removed = await unregisterSeat(ctx, project, "old", { session: signer });
  assert.equal(removed.ok, true);
  const roster = await signedGet(`${hub.base}/peers?project=${project}`, { project, session: signer });
  assert.ok(!roster.json.peers.some(p => p.session === `old:${project}`));
  pass("the old seat's hub row is removed: a write-scoped human key the hub refuses falls back to the seat's own key");

  rmSync(join(process.env.AGENT_BUS_DIR, "keys", "crew-human.json"), { force: true });
  await assert.rejects(swapSigner(ctx), /no local human key to sign with .*; old seat unchanged/);
  pass("with no human key on the machine the swap refuses up front and leaves the old seat unchanged");
  console.log(`${checks} passed, 0 failed`);
} finally {
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}
