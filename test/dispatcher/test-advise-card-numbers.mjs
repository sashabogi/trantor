#!/usr/bin/env node
// #14742: card numbers resolve to the hub's own WorkCards through a fake hub transport (the same
// { ok, status, json } shape signedGet/signedPost return), and every way the lookup can fail is a
// named refusal or the labelled cached fallback, never a hand-built card the planner calls stale.
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adviseCards, resolveCards } from "../../lib/dispatcher/preflight.mjs";

let passed = 0;
const ok = (condition, name) => { assert.ok(condition, name); passed++; console.log(`  ✓ ${name}`); };

const PROJ = "numbers";
const card = (project, id) => ({ project, card: id, revision: 7, kind: "cli", difficulty: "easy", subsystem: "planner", size: "s", deps: [],
  resources: [], needs: [], features: [], effectClass: "workspace", artifactKind: "commit", drillSpecId: "drill",
  featureRegistryHash: "registry", drill: "Check it", readySinceMs: 1000, pin: null });
const QUEUE = [card(PROJ, 5), card(PROJ, 9), card("other", 5)];
const envelope = { schemaVersion: 1, snapshotId: "s-live", snapshot: { readyQueue: QUEUE } };

function fakeHub(reply = () => ({ ok: true, status: 200, json: envelope })) {
  const gets = [], posts = [];
  return {
    gets, posts,
    get: async (path) => { gets.push(path); return reply(path); },
    post: async (path, body) => { posts.push(body); return { ok: false, status: 409, json: { code: "card_stale", reasons: [] } }; },
  };
}

console.log("# advise card numbers (#14742)");

const hub = fakeHub();
const mixed = await resolveCards({ get: hub.get, project: PROJ, cards: [9, card(PROJ, 12), 5] });
ok(mixed.ok && mixed.cards[0] === QUEUE[1] && mixed.cards[2] === QUEUE[0] && mixed.cards[1].card === 12,
  "numbers become the stored WorkCards in place; a full card object passes through");
ok(mixed.snapshotId === "s-live" && hub.gets[0] === `/capacity?version=1&project=${PROJ}`, "an unpinned lookup reads the current snapshot and reports its id");
ok(!mixed.cards.some((c) => c.project === "other"), "a same-numbered card in another project is never picked");

await resolveCards({ get: hub.get, project: PROJ, cards: [5], snapshotId: "s-old" });
ok(hub.gets.at(-1).endsWith("&snapshotId=s-old"), "a pinned snapshot id rides on the lookup");

const objectsOnly = await resolveCards({ get: hub.get, project: PROJ, cards: [card(PROJ, 1)], snapshotId: "s-x" });
ok(objectsOnly.ok && objectsOnly.snapshotId === "s-x" && hub.gets.length === 2, "cards given as objects need no lookup");

for (const value of [0, -3, 1.5, Number.NaN, "5", [5], null]) {
  const r = await resolveCards({ get: hub.get, project: PROJ, cards: [value] });
  ok(!r.ok && r.result.code === "card_number_invalid" && r.result.status === 422, `${JSON.stringify(value)} is refused as an invalid card number`);
}
ok(hub.gets.length === 2, "invalid numbers never reach the hub");

const missing = await resolveCards({ get: hub.get, project: PROJ, cards: [5, 6, 8] });
ok(!missing.ok && missing.result.code === "card_not_ready" && missing.result.cards.join() === "6,8", "every card outside the ready queue is named");

const unversioned = await resolveCards({ get: fakeHub(() => ({ ok: true, status: 200, json: { ts: 1, budgets: [] } })).get, project: PROJ, cards: [5] });
ok(!unversioned.ok && unversioned.result.code === "card_lookup_unavailable", "a hub answering with the display ledger cannot resolve numbers, said plainly");

const forbidden = await resolveCards({ get: fakeHub(() => ({ ok: false, status: 403, json: { code: "permission_denied" } })).get, project: PROJ, cards: [5] });
ok(!forbidden.ok && forbidden.result.code === "permission_denied" && forbidden.result.status === 403, "a refused lookup keeps the hub's code");

const busDir = mkdtempSync(join(tmpdir(), "trantor-card-numbers-"));
const down = fakeHub(() => ({ ok: false, status: 0, reason: "ECONNREFUSED", json: null }));
const none = await adviseCards({ get: down.get, post: down.post, busDir, project: PROJ, cards: [5] });
ok(none.source === "none" && none.unavailable.code === "hub_unreachable" && down.posts.length === 0,
  "with the hub down and nothing cached the advice is none, and nothing is posted");

const stale = fakeHub();
const refused = await adviseCards({ get: stale.get, post: stale.post, busDir, project: PROJ, cards: [9, 5] });
ok(stale.posts[0].snapshotId === "s-live" && stale.posts[0].cards.map((c) => c.card).join() === "5,9" && JSON.stringify(stale.posts[0].cards[0]) === JSON.stringify(QUEUE[0]),
  "adviseCards posts the stored cards in (project, card) order, pinned to the lookup's snapshot");
ok(refused.source === "refused" && refused.code === "card_stale", "the hub's own refusal still comes back unchanged");

console.log(`\ntest-advise-card-numbers: ${passed} passed`);
