import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

// #17737: an agent told to contact another project reported nobody online, because unlinked projects are hidden.
test("an open project is seen and messaged by everyone, and nothing else opens up", async t => {
  mkdirSync(".agent-bus-out", { recursive: true });
  const dir = resolve(mkdtempSync(".agent-bus-out/open-project-"));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const request = async (identity, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
    return { status: response.status, body: await response.json() };
  };
  const owner = generate();
  await request(owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  const enroll = async (name, project, kind) => {
    const identity = generate();
    const invite = await request(owner, "POST", "/invite", { scopes: [{ project, role: "write" }] });
    await request(identity, "POST", "/enroll", { token: invite.body.token, name, kind: "agent" });
    assert.equal((await request(identity, "POST", "/register", { session: name, project, kind })).status, 200);
    return identity;
  };
  const hq = await enroll("mac:hq", "hq", "orch");
  await enroll("seat:hq", "hq", "agent");
  const site = await enroll("mac:site", "site", "orch");
  const other = await enroll("mac:other", "other", "orch");
  const send = (identity, from, to, extra = {}) => request(identity, "POST", "/send", { from, to, text: "May I talk to other?", ...extra });
  const seen = async identity => (await request(identity, "GET", "/peers")).body.peers.map(p => p.session).sort();

  assert.deepEqual(await seen(site), ["mac:site"]);
  assert.equal((await send(site, "mac:site", "mac:hq")).status, 403);
  assert.equal((await request(site, "POST", "/policy", { open: { hq: true } })).status, 403, "only the owner opens a project");
  assert.deepEqual((await request(owner, "POST", "/policy", { open: { hq: true } })).body.open, ["hq"]);

  assert.deepEqual(await seen(site), ["mac:hq", "mac:site", "seat:hq"]);
  const asked = await send(site, "mac:site", "mac:hq");
  assert.equal(asked.status, 200, JSON.stringify(asked.body));
  const inbox = await request(hq, "GET", "/inbox?session=mac%3Ahq&since=0");
  assert.equal(inbox.body.messages.at(-1).text, "May I talk to other?");
  assert.ok((await seen(hq)).includes("mac:site"));
  assert.equal((await send(hq, "mac:hq", "mac:site", { re: asked.body.id })).status, 200, "it can answer");

  for (const extra of [{ kind: "contract" }, { text: "Contract #12: build it" }]) {
    assert.equal((await send(site, "mac:site", "mac:hq", extra)).status, 403, "work orders need a link");
    assert.equal((await send(hq, "mac:hq", "mac:site", extra)).status, 403);
  }
  assert.equal((await send(site, "mac:site", "seat:hq")).status, 403, "its seats stay private");
  const refused = await send(site, "mac:site", "mac:other");
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /Message hq with what you need/);
  assert.equal((await request(site, "GET", "/tasks?project=hq")).status, 403, "no board access");
  assert.equal((await request(site, "POST", "/task", { project: "hq", title: "x" })).status, 403);
  assert.ok(!(await seen(other)).includes("mac:site"));

  await request(owner, "POST", "/policy", { open: { hq: false } });
  assert.deepEqual(await seen(site), ["mac:site"]);
  assert.equal((await send(site, "mac:site", "mac:hq")).status, 403);
});
