import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { migrateLessons, selectLessons } from "../../lib/lessons.mjs";
import { pickLessons } from "../../bin/crew-payload.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const legacyProjects = "example-project-m,example-project-h,example-container.invalid";
process.env.TRANTOR_LEGACY_PROJECTS = legacyProjects;

const legacy = [
  { id: 1, scope: "global", by: "host:trantor", text: "Run your own test file." },
  { id: 2, scope: "global", by: "host:example-project-m", text: "example-project-m build lives in /development/example-project-m." },
  { id: 3, scope: "global", by: "host:trantor", text: "Always send a fresh contract naming the NEW card." },
  { id: 4, scope: "global", by: "host:example-project-e", text: "Use `git rebase <branch>` or `git merge --ff-only`." },
  { id: 5, scope: "global", by: "host:example-project-e", text: "Every contract orders `git checkout -b <branch> <sha>`." },
  { id: 6, scope: "global", by: "anonymous", text: "Keep messages short." },
  { id: 7, scope: "global", by: "host:trantor", text: "example-project-m needs its own build." },
  { id: 8, scope: "global", by: "anonymous", text: "example-project-m and example-project-h need separate gates." },
  { id: 9, scope: "kimi", by: "host:trantor", text: "CLI quirk." },
  { id: 10, scope: "trantor", by: "anonymous", text: "Project scope." },
];
const migrated = structuredClone(legacy);
assert.equal(migrateLessons(migrated), true);
assert.equal(migrateLessons(migrated), false);
assert.equal(migrated[3].revisions[0].text, legacy[3].text);
assert.match(migrated[3].text, /trantor sync/);
assert.match(migrated[4].text, /Seats never create branches/);
assert.equal(migrated[7].project, "unknown");
const seat = selectLessons(migrated, { agent: "codex", project: "trantor", role: "seat" });
assert.deepEqual(seat.map(l => l.id), [1, 6, 10]);
assert.doesNotMatch(pickLessons(seat, "example-project-m contract git rebase").text, /example-project-m|git rebase|git checkout -b|fresh contract/);
assert(selectLessons(migrated, { project: "trantor", role: "orchestrator" }).some(l => l.id === 3));
assert.equal(selectLessons([{ scope: "global", project: "*", text: "shared" }], { project: "trantor", role: "seat" }).length, 1);
const rules = [
  { scope: "global", by: "host:bus-host", text: "Move cards todo->doing->testing->done. In testing run tests." },
  { scope: "global", by: "host:trantor", text: "Never run the FULL npm test from a crew seat — suites spawn hubs and collide." },
];
migrateLessons(rules);
assert.match(rules[0].text, /Stop at testing/);
assert.equal(rules[1].role, "seat");

const dir = join(process.env.TMPDIR, "lesson-scoping");
mkdirSync(dir, { recursive: true });
const stateFile = join(dir, "bus.json");
writeFileSync(stateFile, JSON.stringify({ lessons: legacy }));
let hub = await startTestHub({ dir, env: { RELAY_STATE: stateFile, TRANTOR_LEGACY_PROJECTS: legacyProjects } });
const post = (path, body) => fetch(`${hub.base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
try {
  const get = await fetch(`${hub.base}/lessons?agent=codex&project=trantor&role=seat`);
  assert.equal(get.status, 200);
  assert.deepEqual((await get.json()).lessons.map(l => l.id), [1, 6, 10]);
  assert.equal((await post("/lesson", { text: "missing role" })).status, 400);
  const payload = { text: "New lesson", scope: "global", by: "host:trantor", project: "trantor", role: "seat" };
  assert.equal((await post("/lesson", payload)).status, 200);
  assert.equal((await (await post("/lesson", payload)).json()).dedup, true);
  assert.equal((await (await post("/lesson", { ...payload, role: "orchestrator" })).json()).dedup, undefined);
  assert.equal((await (await post("/lesson", { ...payload, project: "example-project-m" })).json()).dedup, undefined);
  assert.equal((await fetch(`${hub.base}/lessons?role=invalid`)).status, 400);
  assert.equal((await post("/lesson/update", { id: 1, text: "Edited", by: "editor:elsewhere" })).status, 200);
  const updated = (await (await fetch(`${hub.base}/lessons?project=trantor&role=seat`)).json()).lessons.find(l => l.id === 1);
  assert.equal(updated.project, "trantor");
  assert.equal(updated.text, "Edited");
  for (let i = 0; i < 40 && !JSON.parse(readFileSync(stateFile)).lessons[0].lessonVersion; i++) await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(JSON.parse(readFileSync(stateFile)).lessons[0].lessonVersion, 1);
  await hub.stop();
  hub = await startTestHub({ dir, env: { RELAY_STATE: stateFile, TRANTOR_LEGACY_PROJECTS: legacyProjects } });
  const restarted = (await (await fetch(`${hub.base}/lessons?project=trantor&role=seat`)).json()).lessons;
  assert(restarted.some(l => l.text === "New lesson"));
  assert(!restarted.some(l => l.project === "example-project-m" || l.role === "orchestrator"));
} finally {
  await hub.stop();
}
console.log("lesson scoping: migration, prompt, HTTP, deduplication, update and restart checks passed");
