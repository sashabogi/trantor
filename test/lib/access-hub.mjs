import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "./test-hub.mjs";

/// A hub that checks signatures, an owner "sam" and the keys named in people: { key: [name, kind, ...scopes] }.
export async function hubWith(t, people, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "access-holes-"));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", ...env } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const send = async (identity, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
    return { status: response.status, body: await response.json() };
  };
  const stream = (identity, path, signal) => fetch(hub.base + path, { signal, headers: signRequest(identity, { method: "GET", path }) });
  const keys = {};
  for (const [key, [name, kind, ...scopes]] of Object.entries({ owner: ["sam", "human", "owner *"], ...people })) {
    keys[key] = generate();
    const wanted = scopes.map(scope => ({ role: scope.split(" ")[0], project: scope.split(" ")[1] }));
    const token = key === "owner" ? undefined : (await send(keys.owner, "POST", "/invite", { scopes: wanted, kind, name })).body.token;
    const enrolled = await send(keys[key], "POST", "/enroll", { name, kind, scopes: wanted, token });
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  }
  return { ...keys, send, stream };
}
