#!/usr/bin/env node
// #14765: an idle seat parks in a long poll; its lastSeen must keep moving while the poll is held.
import assert from "node:assert/strict";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

const hub = await startTestHub({ ticks: true, env: { RELAY_POLL_TOUCH_MS: "1000" } });
const project = "poll-keepalive";
const session = `codex:${project}`;
const lastSeen = async () => {
  const { peers } = await (await fetch(`${hub.base}/peers?project=${project}`)).json();
  return peers.find(peer => peer.session === session)?.lastSeen || 0;
};

try {
  const registered = await fetch(hub.base + "/register", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ session, project, status: "idle", kind: "agent" }) });
  assert.equal(registered.status, 200);
  const { cursor } = await (await fetch(`${hub.base}/poll?session=${encodeURIComponent(session)}&since=999999&wait=6`)).json();
  const before = await lastSeen();
  await hub.later(100);
  const held = fetch(`${hub.base}/poll?session=${encodeURIComponent(session)}&since=${cursor}&wait=280`);
  const start = await eventually(async () => { const seen = await lastSeen(); return seen > before && seen; }, "the poll to reach the hub");
  await hub.later(2000);
  const mid = await eventually(async () => { const seen = await lastSeen(); return seen > start && seen; }, "lastSeen to move while the poll is held");
  assert.ok(mid - start >= 1500, `lastSeen moved ${mid - start} ms during a held poll; want at least 1500`);
  await hub.later(280_000);
  assert.equal((await held).status, 200);
  console.log("ok poll keepalive: lastSeen advanced while the poll was held");
} finally {
  await hub.stop();
}
