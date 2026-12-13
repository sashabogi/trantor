import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeUpSeat, parkedSeat, reviveCommand, restartRetryAt } from "../../lib/seat-revival.mjs";
import { seatWhyWithHub } from "../../lib/seat-why-hub.mjs";
import { queuedWording } from "../../lib/turn-policy.mjs";

test("park recovery command targets the exact persona and machine", () => {
  assert.equal(reviveCommand("codex-2", "codex", "linuxbox"), "trantor up --machine linuxbox --as codex-2 codex");
  assert.equal(reviveCommand("codex-2", "codex"), "trantor up --as codex-2 codex");
  assert.match(queuedWording(Number.MAX_SAFE_INTEGER, "oom", "codex", 1, Date.now(), reviveCommand("codex-2", "codex", "linuxbox")), /--machine linuxbox --as codex-2 codex/);
});
test("numbered agents resolve before routing; provider pins survive", () => {
  assert.deepEqual(normalizeUpSeat({ specs: ["codex-2"] }), { specs: ["codex"], persona: "codex-2" });
  assert.deepEqual(normalizeUpSeat({ specs: ["glm-3:zai-coding-plan/glm"] }), { specs: ["glm:zai-coding-plan/glm"], persona: "glm-3" });
  assert.throws(() => normalizeUpSeat({ specs: ["codex-2"], persona: "codex-4" }), /conflicts/);
  assert.throws(() => normalizeUpSeat({ specs: ["codex-2", "kimi"] }), /one at a time/);
});
test("only this project's current park can authorize replacing an occupied seat", () => {
  const dir = mkdtempSync(join(tmpdir(), "seat-revival-"));
  try {
    const file = join(dir, "park-codex-2-trantor.json");
    assert.equal(parkedSeat(dir, "trantor", "codex-2"), false);
    const park = { persona: "codex-2", project: "trantor", reason: "oom", until: Number.MAX_SAFE_INTEGER };
    writeFileSync(file, JSON.stringify(park));
    assert.equal(parkedSeat(dir, "trantor", "codex-2"), true);
    writeFileSync(file, JSON.stringify({ ...park, project: "elsewhere" }));
    assert.equal(parkedSeat(dir, "trantor", "codex-2"), false);
    writeFileSync(file, JSON.stringify({ ...park, until: 1 }));
    assert.equal(parkedSeat(dir, "trantor", "codex-2"), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("restart clears the unbounded park deadline; finite backoff stays paced", () => {
  assert.equal(restartRetryAt(Number.MAX_SAFE_INTEGER), 0);
  assert.equal(restartRetryAt(undefined), 0);
  assert.equal(restartRetryAt(1800000000000), 1800000000000);
});
const peer = { session: "codex-2:trantor", machine: "linuxbox", online: true, phase: "working", phaseSince: Date.now(), card: 16068, agent: "codex" };
const get = row => async () => ({ ok: true, json: { peers: [row] } });
test("remote hub runner wins over stale local auth failure and card", async () => {
  const out = await seatWhyWithHub("trantor", "codex-2", { machine: "laptop", get: get(peer), local: () => { throw new Error("must not read stale local evidence"); } });
  assert.equal(out.state, "remote-live");
  assert.equal(out.turnState.card, 16068);
  assert.match(out.why, /Local evidence is stale/);
  assert.equal(out.today, null);
});
test("remote park and offline status retain the machine-specific revival command", async () => {
  for (const row of [{ ...peer, phase: "parked", status: "parked (oom)" }, { ...peer, online: false }]) {
    const out = await seatWhyWithHub("trantor", "codex-2", { machine: "laptop", get: get(row) });
    assert.match(out.advice, /trantor up --machine linuxbox --as codex-2 codex/);
  }
});
test("hub failure and local peers preserve offline diagnostics", async () => {
  const local = () => ({ state: "dead-auth" });
  for (const fetch of [get({ ...peer, machine: "laptop" }), async () => { throw new Error("offline"); }]) {
    assert.deepEqual(await seatWhyWithHub("trantor", "codex-2", { machine: "laptop", get: fetch, local }), { state: "dead-auth" });
  }
});
