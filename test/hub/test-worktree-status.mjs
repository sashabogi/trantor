#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { routeWorktreeStatus } from "../../hub/routes/worktree-status.mjs";

const snapshot = {
  seat: "kimi-9", project: "trantor", machine: "remotehost", branch: "seat/kimi-9",
  head: "79ddb50a6742f8101420c2d77be8696946c7a189", ahead: 0, fileCount: 1,
  files: [{ path: "lib/worktree-status.mjs", status: "??", added: 20, removed: 0 }],
  observedAt: 1000, sequence: 1,
};
const identity = (name, kind, project, role) => ({ name, kind, scopes: [{ project, role }] });
const reader = { identity: identity("reader", "human", "trantor", "read") };
const writer = { identity: identity("kimi-9:trantor", "agent", "trantor", "write") };
const outsider = { identity: identity("outsider", "human", "other", "read") };

function allows(identity, project, role) {
  const rank = { read: 1, write: 2, owner: 3 };
  return identity?.scopes?.some(scope =>
    (scope.project === "*" || scope.project === project) && rank[scope.role] >= rank[role]) || false;
}

test("worktree status is writable by its seat and readable only by project readers", async () => {
  const events = [];
  let requestBody = {};
  const ctx = {
    AUTH_MODE: "enforce",
    body: async () => requestBody,
    canon: value => value,
    now: () => 2000,
    canRead: (auth, project) => allows(auth?.identity, project, "read"),
    scopeAllows: allows,
    pushEventToStreams: event => events.push(event),
    json: (res, code, payload) => { Object.assign(res, { code, payload }); return true; },
  };
  const call = async (method, auth, body = {}, project = "trantor") => {
    requestBody = body;
    const res = {};
    const handled = await routeWorktreeStatus({ req: { method }, res, q: { project }, P: "/worktree-status", auth, ctx });
    assert.equal(handled, true);
    return res;
  };

  let res = await call("GET", reader);
  assert.equal(res.code, 200);
  assert.deepEqual(res.payload.statuses, []);
  res = await call("GET", outsider);
  assert.equal(res.code, 403);
  res = await call("POST", reader, snapshot);
  assert.equal(res.code, 403);
  res = await call("POST", { identity: identity("other:trantor", "agent", "trantor", "write") }, snapshot);
  assert.equal(res.code, 403);

  res = await call("POST", writer, snapshot);
  assert.equal(res.code, 200);
  assert.equal(res.payload.ok, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, "worktree-status");
  assert.deepEqual(events[0].status, snapshot);

  res = await call("GET", reader);
  assert.equal(res.code, 200);
  assert.deepEqual(res.payload.statuses, [snapshot]);
  res = await call("GET", outsider);
  assert.equal(res.code, 403);

  res = await call("POST", writer, { ...snapshot, observedAt: 999, sequence: 2, fileCount: 0, files: [] });
  assert.equal(res.code, 200);
  assert.deepEqual(res.payload.status, snapshot, "an older report cannot replace the latest snapshot");
  assert.equal(events.length, 1, "a stale report emits no new event");

  res = await call("POST", writer, { ...snapshot, fileCount: 0 });
  assert.equal(res.code, 400, "fileCount must cover every listed file");
  res = await call("GET", reader, {}, "");
  assert.equal(res.code, 400, "a project is required for reads");
});
