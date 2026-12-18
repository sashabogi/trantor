import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startTestHub } from "../lib/test-hub.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";

test("conditional task reads preserve projection, freshness and authorization", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tasks-conditional-"));
  const tasks = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, project: "p", title: `card ${i}`,
    status: "todo", log: Array.from({ length: 3 }, () => ({ text: "x".repeat(1800) })), ts: 1, updated: 1 }));
  writeFileSync(join(dir, "bus.json"), JSON.stringify({ tasks, taskSeq: 200 }));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  const owner = generate(), reader = generate();
  async function request(identity, method, path, payload) {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const response = await fetch(hub.base + path, { method, body,
      headers: signRequest(identity, { method, path, body }) });
    const raw = await response.text();
    return { status: response.status, raw, body: JSON.parse(raw) };
  }
  try {
    assert.equal((await request(owner, "POST", "/enroll", { name: "owner", kind: "human" })).status, 200);
    const full = await request(owner, "GET", "/tasks?project=p");
    assert.equal(full.body.tasks.length, 200);
    assert.equal(full.body.rev.length, 64);
    const unchanged = await request(owner, "GET", `/tasks?project=p&since=${full.body.rev}`);
    assert.deepEqual(unchanged.body, { rev: full.body.rev, unchanged: true });
    assert.ok(unchanged.raw.length < 100 && full.raw.length > 1_000_000);
    const slim = await request(owner, "GET", `/tasks?project=p&fields=slim&since=${full.body.rev}`);
    assert.equal(slim.body.fields, "slim");
    assert.equal(slim.body.tasks[0].log, undefined);
    assert.notEqual(slim.body.rev, full.body.rev);
    const opened = await request(owner, "GET", `/tasks?project=p&fields=slim&card=1&since=${slim.body.rev}`);
    assert.equal(opened.body.tasks[0].log.length, 3);
    assert.notEqual(opened.body.rev, slim.body.rev);
    await request(owner, "POST", "/task/update", { id: 1, title: "changed" });
    const changed = await request(owner, "GET", `/tasks?project=p&since=${full.body.rev}`);
    assert.equal(changed.body.tasks[0].title, "changed");
    assert.notEqual(changed.body.rev, full.body.rev);
    await request(owner, "POST", "/task/update", { id: 1, delete: true });
    const deleted = await request(owner, "GET", `/tasks?project=p&since=${changed.body.rev}`);
    assert.equal(deleted.body.tasks.length, 199);
    const invite = await request(owner, "POST", "/invite", { scopes: [{ project: "other", role: "read" }] });
    assert.equal((await request(reader, "POST", "/enroll", { token: invite.body.token, name: "reader", kind: "human" })).status, 200);
    assert.equal((await request(reader, "GET", `/tasks?project=p&since=${deleted.body.rev}`)).status, 403);
    const filtered = await request(reader, "GET", `/tasks?since=${deleted.body.rev}`);
    assert.deepEqual(filtered.body.tasks, []);
    console.log(`unchanged board: ${full.raw.length}B -> ${unchanged.raw.length}B`);
  } finally { await hub.stop(); }
});
