#!/usr/bin/env node
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { loadOrCreate } from "../../lib/identity.mjs";
import { sfetchJson } from "../../lib/signed-fetch.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const hub = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
const owner = loadOrCreate("lesson-auth-owner", "human");
const seat = loadOrCreate("lesson-auth-seat:lesson-a");
const wildcard = loadOrCreate("lesson-auth-wildcard:lesson-a");
const unhomed = loadOrCreate("lesson-auth-unhomed");

async function post(identity, path, payload) {
  const response = await sfetchJson(`${hub.base}${path}`, { identity, payload });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

async function lessons(project) {
  const response = await sfetchJson(`${hub.base}/lessons?project=${project}&role=seat`, { method: "GET", identity: owner });
  assert.equal(response.status, 200);
  return (await response.json()).lessons || [];
}

try {
  for (const [identity, kind, scopes] of [
    [owner, "human", [{ project: "*", role: "owner" }]],
    [seat, "agent", [{ project: "lesson-a", role: "write" }]],
    [wildcard, "agent", [{ project: "*", role: "write" }]],
    [unhomed, "agent", [{ project: "*", role: "write" }]],
  ]) {
    const enrolled = await post(identity, "/enroll", { name: identity.name, kind, scopes });
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled));
  }

  const attackText = "project A must not inject this lesson into project B";
  const attack = await post(seat, "/lesson", {
    role: "seat", scope: "global", text: attackText, by: "host:lesson-b",
  });
  assert.equal(attack.status, 200, JSON.stringify(attack));
  const aAfterAttack = await lessons("lesson-a");
  assert.equal(aAfterAttack.find(lesson => lesson.text === attackText)?.project, "lesson-a");
  assert(!(await lessons("lesson-b")).some(lesson => lesson.text === attackText));

  const legitimateText = "a legitimate project A lesson still lands";
  const legitimate = await post(seat, "/lesson", {
    role: "seat", scope: "global", project: "lesson-a", text: legitimateText, by: seat.name,
  });
  assert.equal(legitimate.status, 200, JSON.stringify(legitimate));
  assert((await lessons("lesson-a")).some(lesson => lesson.text === legitimateText && lesson.project === "lesson-a"));
  assert(!(await lessons("lesson-b")).some(lesson => lesson.text === legitimateText));

  const scopedCrossProject = await post(seat, "/lesson", {
    role: "seat", scope: "global", project: "lesson-b", text: "scoped cross-project attempt", by: seat.name,
  });
  assert.equal(scopedCrossProject.status, 403, JSON.stringify(scopedCrossProject));

  const wildcardCrossProject = await post(wildcard, "/lesson", {
    role: "seat", scope: "global", project: "lesson-b", text: "wildcard cross-project attempt", by: wildcard.name,
  });
  assert.equal(wildcardCrossProject.status, 403, JSON.stringify(wildcardCrossProject));
  assert.match(wildcardCrossProject.body.error, /cross-project/);

  const missingProject = await post(unhomed, "/lesson", {
    role: "seat", scope: "global", text: "a non-owner without a project is refused", by: unhomed.name,
  });
  assert.equal(missingProject.status, 400, JSON.stringify(missingProject));
  assert.match(missingProject.body.error, /project required/);

  const wildcardProject = await post(wildcard, "/lesson", {
    role: "seat", scope: "global", project: "*", text: "a wildcard cannot make a non-owner lesson global", by: wildcard.name,
  });
  assert.equal(wildcardProject.status, 200, JSON.stringify(wildcardProject));
  assert((await lessons("lesson-a")).some(lesson => lesson.text === "a wildcard cannot make a non-owner lesson global" && lesson.project === "lesson-a"));

  const ownerGlobal = await post(owner, "/lesson", {
    role: "seat", scope: "global", text: "an owner may file a global lesson", by: owner.name,
  });
  assert.equal(ownerGlobal.status, 200, JSON.stringify(ownerGlobal));
  assert((await lessons("lesson-a")).some(lesson => lesson.text === "an owner may file a global lesson" && lesson.project === "*"));
} finally {
  await hub.stop();
}

console.log("lesson auth: signer attribution, cross-project guards and legitimate writes passed");
