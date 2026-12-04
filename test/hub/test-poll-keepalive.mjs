#!/usr/bin/env node
// #14765: an idle seat parks in a long poll; its lastSeen must keep moving while the poll is held.
import assert from "node:assert/strict";
import { startTestHub } from "../lib/test-hub.mjs";

const hub = await startTestHub({ env: { RELAY_POLL_TOUCH_MS: "1000" } });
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
  const poll = fetch(`${hub.base}/poll?session=${encodeURIComponent(session)}&since=999999&wait=6`);
  await new Promise(resolve => setTimeout(resolve, 300));
  const { cursor } = await (await poll).json();
  const held = fetch(`${hub.base}/poll?session=${encodeURIComponent(session)}&since=${cursor}&wait=6`).catch(() => null);
  await new Promise(resolve => setTimeout(resolve, 500));
  const start = await lastSeen();
  await new Promise(resolve => setTimeout(resolve, 3000));
  const mid = await lastSeen();
  assert.ok(mid - start >= 1500, `lastSeen moved ${mid - start} ms during a held poll; want at least 1500`);
  await held;
  console.log("ok poll keepalive: lastSeen advanced while the poll was held");
} finally {
  await hub.stop();
}
