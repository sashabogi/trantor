import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ACCESS, accessTo, decide } from "../../hub/access-table.mjs";
import { createAuthRuntime } from "../../hub/auth.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { ROUTES } from "../lib/access-matrix.mjs";
import { hubSources, routesIn, pattern } from "../lib/route-scan.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const rows = ACCESS.map(entry => ({ ...entry, path: pattern(entry.path) }));
const listed = ({ path, method }) => rows.some(entry => entry.path === path && (!method || entry.method === "*" || entry.method === method));
const missing = sources => sources.flatMap(routesIn).filter(route => !listed(route)).map(r => `${r.method || "any method"} ${r.path} (${r.where})`);

test("every route in the hub has a row", () => {
  assert.deepEqual(missing(hubSources()), []);
  const added = [{ name: "new.mjs", text: 'if (req.method === "POST" && P === "/brand/new") {\nif (req.method === "PUT" && P === "/tasks") {\n'
    + "const m = /^\\/dispatch\\/([^/]+)(?:\\/(stop|pause))?$/.exec(P);" }];
  assert.deepEqual(missing(added), ["POST /brand/new (new.mjs:1)", "PUT /tasks (new.mjs:2)", "any method /dispatch/:x/pause (new.mjs:3)"]);
});

test("every row belongs to a route, once, and is in the frozen answers", () => {
  const paths = new Set(hubSources().flatMap(routesIn).map(route => route.path));
  assert.deepEqual(rows.filter(entry => !paths.has(entry.path)).map(entry => entry.path), []);
  const names = rows.map(entry => entry.method + " " + entry.path);
  assert.deepEqual(names.filter((name, at) => names.indexOf(name) !== at), []);
  const asked = new Set(ROUTES.map(({ method, path }) => accessTo(method, path)));
  assert.deepEqual(ACCESS.filter(entry => !asked.has(entry)).map(entry => entry.method + " " + entry.path), []);
});

test("a row says only what decide knows", () => {
  const known = { needs: ["public", "signed", "read", "write", "approver", "owner"], unnamed: [undefined, "route", "shared", "home"], by: [undefined, "speaker", "route", "stored"] };
  for (const entry of ACCESS) for (const [column, values] of Object.entries(known)) {
    assert.ok(values.includes(entry[column]), entry.method + " " + entry.path + ": " + column + " " + entry[column]);
  }
});

test("a route without a row is refused, also for the owner and also when signatures are off", () => {
  const signer = { identity: { kind: "human" }, grants: [{ project: "*", role: "owner" }], home: "" };
  for (const [method, path] of [["POST", "/brand/new"], ["GET", "/tasks/1"], ["DELETE", "/task"], ["POST", "/dispatch/a1/pause"], ["POST", "/dispatcher/anything"]]) {
    for (const mode of ["enforce", "warn", "off"]) {
      assert.equal(decide({ mode, method, entry: accessTo(method, path), signer, project: "home" }).code, 404, method + " " + path);
    }
  }
});

test("the hub's own check no longer takes an unlisted POST for a write", () => {
  const runtime = createAuthRuntime({ state: { aliases: {}, peers: {} }, markDirty() {}, AUTH_MODE: "enforce" });
  const writer = { ok: true, identity: { name: "glm:home", kind: "agent", scopes: [{ project: "home", role: "write" }] } };
  assert.equal(runtime.authorize(writer, "POST", "/project", "home").ok, true);
  assert.equal(runtime.authorize(writer, "POST", "/brand/new", "home").code, 404);
});

test("the running hub refuses an unlisted route and still asks for a signature first", async t => {
  const dir = mkdtempSync(join(tmpdir(), "access-table-"));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const send = async (identity, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const headers = { "content-type": "application/json", ...(identity ? signRequest(identity, { method, path, body }) : null) };
    return (await fetch(hub.base + path, { method, body, headers })).status;
  };
  const owner = generate(), agent = generate();
  assert.equal(await send(owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] }), 200);
  assert.equal(await send(agent, "POST", "/enroll", { name: "glm:home", kind: "agent", scopes: [{ project: "home", role: "write" }] }), 200);
  assert.equal(await send(null, "POST", "/brand/new", { project: "home" }), 401);
  for (const identity of [owner, agent]) assert.equal(await send(identity, "POST", "/brand/new", { project: "home" }), 404);
  assert.equal(await send(agent, "GET", "/tasks?project=home"), 200);
  assert.equal(await send(agent, "GET", "/tasks?project=foreign"), 403);
  assert.equal(await send(agent, "POST", "/sweep", { project: "home" }), 403);
});
