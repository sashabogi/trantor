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
    assert.deepEqual(r.body, { mode: "developer", overrides: {}, revision: 0, updatedBy: null, updatedAtMs: null,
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
  const configured = gitPolicy({ ...update("mixed"), updatedBy: "owner", updatedAtMs: 100 });
  const result = await readGitPolicy({ hub: "http://fixture", project: "p", fetchImpl: () => ({ ok: true,
    json: async () => ({ ...configured, effective: { land: "auto", integrate: "auto", push: "autonomy" } }) }) });
  assert.deepEqual(result, configured);
});

test("signed PUT authenticates its body and persists policy across a real hub restart", async t => {
  const { mkdirSync, mkdtempSync, rmSync, readFileSync, existsSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { startTestHub } = await import("../lib/test-hub.mjs");
  const { generate, signRequest } = await import("../../lib/identity.mjs");
  const output = fileURLToPath(new URL("../../.agent-bus-out/", import.meta.url));
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(`${output}git-policy-`);
  const { execFileSync } = await import("node:child_process");
  const repo = `${dir}/p`;
  mkdirSync(repo);
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", TRANTOR_AGENT_IDENTITY: "", RELAY_SESSION: "" };
  for (const args of [["init", "-qb", "main"], ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-qm", "base"]]) {
    execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "pipe" });
  }
  const owner = generate();
  const reader = generate();
  const other = generate();
  let hub;
  t.after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });
  const env = { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_HOST: "127.0.0.1", RELAY_STORE: "json",
    TRANTOR_DEV_ROOT: dir, RELAY_STATE: `${dir}/bus.json`, AGENT_BUS_DIR: dir, RELAY_BOOTSTRAP_TOKEN: "", RELAY_DATABASE_URL: "", POSTGRES_URL: "" };
  hub = await startTestHub({ dir, env });
  const call = async (who, method, path, input, signedInput = input) => {
    const body = input === undefined ? undefined : JSON.stringify(input);
    const signedBody = signedInput === undefined ? undefined : JSON.stringify(signedInput);
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(who, { method, path, body: signedBody }) } });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await call(owner, "POST", "/enroll", { name: "operator", kind: "human" })).status, 200);
  for (const [who, project] of [[reader, "p"], [other, "q"]]) {
    const invite = await call(owner, "POST", "/invite", { scopes: [{ project, role: "read" }], kind: "agent" });
    assert.equal(invite.status, 200);
    assert.equal((await call(who, "POST", "/enroll", { name: `reader:${project}`, kind: "agent", token: invite.body.token })).status, 200);
  }
  const path = "/projects/p/git-policy";
  assert.equal((await call(reader, "GET", path)).body.mode, "developer");
  assert.ok(existsSync(`${repo}/.git/hooks/reference-transaction`));
  assert.equal(JSON.parse(readFileSync(`${repo}/.git/trantor-git-policy.json`, "utf8")).policy.mode, "developer");
  assert.equal((await call(other, "GET", path)).status, 403);
  assert.equal((await call(reader, "PUT", path, update())).status, 403);
  assert.equal((await call(owner, "PUT", path, update("orchestrator"), update("developer"))).status, 401);
  const saved = await call(owner, "PUT", path, update());
  assert.equal(saved.status, 200);
  assert.equal(saved.body.mode, "orchestrator");
  assert.equal(saved.body.updatedBy, owner.pubkey);
  assert.ok(saved.body.updatedAtMs > 0);
  assert.equal(JSON.parse(readFileSync(`${repo}/.git/trantor-git-policy.json`, "utf8")).policy.mode, "orchestrator");
  assert.equal((await call(owner, "PUT", path, update())).status, 409);
  const deadline = Date.now() + 5000;
  while (!existsSync(`${dir}/bus.json`) || !readFileSync(`${dir}/bus.json`, "utf8").includes('"gitPolicy"')) {
    assert.ok(Date.now() < deadline, "policy persisted before restart");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  await hub.stop();
  hub = await startTestHub({ dir, env });
  assert.deepEqual((await call(reader, "GET", path)).body, saved.body);
});
