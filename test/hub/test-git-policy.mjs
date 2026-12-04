import assert from "node:assert/strict";
import { test } from "node:test";
import { routeGitPolicy } from "../../hub/routes/git-policy.mjs";
import { createAuthRuntime } from "../../hub/auth.mjs";
import { gitPolicy, readGitPolicy } from "../../lib/git-guard.mjs";

function fixture() {
  const state = { aliases: {}, projectMeta: { p: { description: "kept" } } };
  let dirty = 0;
  const markDirty = () => { dirty++; };
  const authRuntime = createAuthRuntime({ state, markDirty, AUTH_MODE: "enforce" });
  const call = (method, identity, payload, project = "p") => routeGitPolicy({
    req: { method }, res: {}, P: `/projects/${project}/git-policy`, auth: { ok: true, identity },
    ctx: { ...authRuntime, state, markDirty, body: async () => payload, json: (_res, status, body) => ({ status, body }) },
  });
  return { state, call, dirty: () => dirty };
}
const identity = (role, project = "p") => ({ pubkey: `${role}:${project}`, scopes: [{ project, role }] });
const update = (mode = "orchestrator", revision = 0, overrides = {}) => ({ mode, revision, overrides });

test("project readers get strict Developer policy before configuration; unrelated readers are refused", async () => {
  const f = fixture();
  for (const role of ["read", "write", "owner"]) {
    const r = await f.call("GET", identity(role));
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { mode: "developer", overrides: {}, revision: 0, updatedBy: null,
      effective: { land: "click", integrate: "click", push: "click" } });
  }
  assert.equal((await f.call("GET", identity("owner", "q"))).status, 403);
  assert.equal((await f.call("GET", null)).status, 403);
  assert.equal(f.dirty(), 0);
});

test("only project owners write, revisions serialize updates, and metadata survives", async () => {
  const f = fixture();
  for (const who of [identity("read"), identity("write"), identity("owner", "q")]) {
    assert.equal((await f.call("PUT", who, update())).status, 403);
  }
  const owner = identity("owner");
  const first = await f.call("PUT", owner, update());
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.effective, { land: "auto", integrate: "auto", push: "autonomy" });
  assert.equal(first.body.updatedBy, owner.pubkey);
  assert.equal(first.body.revision, 1);
  assert.equal(f.state.projectMeta.p.description, "kept");
  assert.equal((await f.call("PUT", owner, update())).status, 409);
  assert.equal(f.dirty(), 1);
  const mixed = await f.call("PUT", owner, update("mixed", 1));
  assert.deepEqual(mixed.body.effective, { land: "review", integrate: "review", push: "click" });
  assert.deepEqual((await f.call("GET", identity("read"))).body, mixed.body);
});

test("per-mode overrides remain explicit and malformed updates cannot grant permission", async () => {
  const f = fixture();
  const overrides = { developer: { land: "auto" }, orchestrator: { push: "click" } };
  const result = await f.call("PUT", identity("owner"), update("developer", 0, overrides));
  assert.equal(result.body.effective.land, "auto");
  assert.equal(result.body.effective.integrate, "click");
  assert.deepEqual(result.body.overrides, overrides);
  for (const value of [{ ...update(), mode: "unknown" }, { ...update(), effective: { land: "auto" } },
    update("mixed", 1, { mixed: { push: "auto" } }), update("mixed", 1, { surprise: {} })]) {
    assert.equal((await f.call("PUT", identity("owner"), value)).status, 400);
  }
  assert.equal((await f.call("GET", identity("owner", "*"), undefined, "__proto__")).status, 400);
});

test("unreachable, unknown or malformed policies resolve to Developer; effective is derived", async () => {
  for (const fetchImpl of [() => { throw new Error("offline"); }, () => ({ ok: false }),
    () => ({ ok: true, json: async () => ({ mode: "unknown" }) })]) {
    assert.deepEqual(await readGitPolicy({ hub: "http://fixture", project: "p", fetchImpl }), gitPolicy(null));
  }
  const configured = gitPolicy({ ...update("mixed"), updatedBy: "owner" });
  const result = await readGitPolicy({ hub: "http://fixture", project: "p", fetchImpl: () => ({ ok: true,
    json: async () => ({ ...configured, effective: { land: "auto", integrate: "auto", push: "autonomy" } }) }) });
  assert.deepEqual(result, configured);
});
