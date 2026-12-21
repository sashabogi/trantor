// The wire fixture preserves selected real Kimi Code 2.7.2 protocol-1.5 envelopes and Bash call/result shapes.
// Bodies, IDs, model, times and paths are sanitized placeholders; state.json identity is created in isolated tests.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { decodeProviderTranscript, providerRecapEvidence } from "../../lib/provider-transcripts.mjs";
import { findKimiSession, kimiEnvironment, validateKimiTranscript } from "../../lib/orchestrator-kimi.mjs";
import { orchestratorAdapter, orchestratorReadiness, runRecordedKimi } from "../../lib/orchestrator-agents.mjs";
import { orchestratorCommand, orchestratorResumeArgv } from "../../bin/crew/open.mjs";
import { takeoverSession } from "../../lib/handoff-takeover.mjs";
import { loadPendingHandoff, completeHandoffRecap, releaseHandoffClaim } from "../../hooks/lib/handoff-claims.mjs";
import { takeoverKickoff } from "../../bin/baton-pane.mjs";
import { switchOrchestrator } from "../../lib/orchestrator-switch.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const home = process.env.HOME, dir = join(home, "project"), store = join(home, ".kimi-code");
mkdirSync(dir, { recursive: true });
mkdirSync(join(dir, ".git"));
writeFileSync(join(dir, "context.md"), "Read-first context");
mkdirSync(join(store, "credentials"), { recursive: true });
writeFileSync(join(store, "config.toml"), 'default_model = "operator-model"\n');
writeFileSync(join(store, "credentials/kimi-code.json"), JSON.stringify({ refresh_token: "fixture" }));
writeFileSync(join(store, "mcp.json"), JSON.stringify({ mcpServers: { relay: { command: "node", args: [join(root, "mcp.mjs")], env: { RELAY_AGENT: "seat", RELAY_URL: "http://wrong.invalid" } } } }));
const ctx = { home, dir, root, project: "demo", agent: "kimi", permissions: "ask", env: { ...process.env, HERDR_PANE_ID: "" } };
const fixture = readFileSync(new URL("../fixtures/handoff/kimi-wire.jsonl", import.meta.url), "utf8").replaceAll("__PROJECT__", dir);
const rows = fixture.trim().split("\n").map(JSON.parse);
const jsonl = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";
function session(id, created = Date.now(), cwd = dir) {
  const base = join(store, "sessions/wd_fixture", id);
  const transcriptPath = join(base, "agents/main/wire.jsonl");
  mkdirSync(join(base, "agents/main"), { recursive: true });
  writeFileSync(join(base, "state.json"), JSON.stringify({ id, cwd, createdAt: created }));
  writeFileSync(transcriptPath, jsonl(rows.slice(0, 2)));
  return { id, transcriptPath, base };
}
const first = session("kimi-successor");
const evidence = list => providerRecapEvidence(jsonl(list), { agent: "kimi", projectDir: dir, sessionId: first.id, paths: ["context.md"], claimedAt: 0 });

test("sanitized current wire decodes public messages, exact session id, model and successful reads", () => {
  const decoded = decodeProviderTranscript(fixture, { agent: "kimi", transcriptPath: first.transcriptPath });
  assert.equal(decoded.id, first.id); assert.equal(decoded.cwd, dir); assert.equal(decoded.model, "configured-model");
  assert.deepEqual(decoded.messages.map(m => m.role), ["user", "assistant"]);
  assert.deepEqual(evidence(rows), { replied: true, missed: [] });
  assert.deepEqual(evidence(rows.filter(r => r.event?.type !== "tool.result")).missed, ["context.md"]);
  const failed = structuredClone(rows); failed[4].event.result.isError = true;
  assert.deepEqual(evidence(failed).missed, ["context.md"]);
  const foreign = rows.map(r => ({ ...r, agentId: "worker" }));
  assert.deepEqual(evidence(foreign), { replied: false, missed: ["context.md"] });
  const unmatched = structuredClone(rows); unmatched[4].event.toolCallId = "foreign";
  assert.deepEqual(evidence(unmatched).missed, ["context.md"]);
  assert.deepEqual(providerRecapEvidence(fixture, { agent: "kimi", projectDir: dir, paths: ["context.md"], claimedAt: 1900000000 }), { replied: false, missed: ["context.md"] });
  const thinking = structuredClone(rows); thinking[5].event.part = { type: "think", think: "private" };
  assert.equal(evidence(thinking).replied, false);
  assert.equal(decodeProviderTranscript(fixture + '{"type":', { agent: "kimi" }).messages.length, 2);
});

test("session discovery rejects ambiguity, wrong cwd and mismatched wire identity", () => {
  assert.equal(findKimiSession(ctx, { id: first.id }).id, first.id);
  const other = session("kimi-other");
  assert.equal(findKimiSession(ctx, { since: 0 }), null);
  assert.equal(findKimiSession(ctx, { since: 0, excluded: [other.id] }).id, first.id);
  assert.throws(() => validateKimiTranscript(ctx, other.id, first.transcriptPath), /does not match/);
  assert.equal(findKimiSession({ ...ctx, dir: home }, { id: first.id }), null);
  rmSync(other.base, { recursive: true });
});

test("Kimi launch/resume are persistent and permission-aware; readiness requires login and relay", async () => {
  const adapter = orchestratorAdapter("kimi");
  assert.deepEqual(adapter.launch({ permissions: "bypass", model: "selected" }), ["kimi", "--model", "selected", "--auto"]);
  assert.deepEqual(adapter.resume({ permissions: "ask", id: first.id }), ["kimi", "-S", first.id]);
  assert.equal(await orchestratorReadiness("kimi", ctx, async () => "version"), "ready");
  assert.match(orchestratorCommand(ctx, ""), /orchestrator-agents/);
  assert.ok(orchestratorResumeArgv(ctx, first.id).includes("-S"));
  assert.match(takeoverKickoff("kimi", { switchHandoff: "handoff.json" }), /FIRST run `trantor claim`/);
  const credentials = join(store, "credentials/kimi-code.json");
  writeFileSync(credentials, "{}");
  assert.equal(await orchestratorReadiness("kimi", ctx, async () => "version"), "no provider login");
  writeFileSync(credentials, JSON.stringify({ refresh_token: "fixture" }));
});

test("launch overlay preserves provider config and isolates relay identity without editing user files", () => {
  const identity = { RELAY_SESSION: "studio:demo", RELAY_AGENT: "", RELAY_URL: "http://hub.invalid" };
  const original = readFileSync(join(store, "mcp.json"), "utf8");
  const overlay = kimiEnvironment(ctx, identity, "binding.json");
  try {
    assert.equal(readFileSync(join(overlay.directory, "config.toml"), "utf8"), readFileSync(join(store, "config.toml"), "utf8"));
    assert.deepEqual(JSON.parse(readFileSync(join(overlay.directory, "mcp.json"))).mcpServers.relay.env, identity);
    assert.equal(overlay.env.TRANTOR_ORCH_BINDING, "binding.json");
    assert.equal(overlay.env.TRANTOR_KIMI_HOME, store);
    assert.equal(readFileSync(join(store, "mcp.json"), "utf8"), original);
    assert.equal(findKimiSession({ ...ctx, env: overlay.env }, { id: first.id }).id, first.id);
  } finally { rmSync(overlay.directory, { recursive: true }); }
});

test("claim binds native state and refuses pre-claim, incomplete, failed and foreign evidence", () => {
  const handoffs = join(home, "handoffs"); mkdirSync(handoffs);
  const handoff = join(handoffs, "demo-1.json");
  writeFileSync(handoff, JSON.stringify({ id: "demo-1", project: dir, consumed: false, summary: "## READ FIRST\ncontext.md" }));
  writeFileSync(first.transcriptPath, fixture);
  const claimant = takeoverSession({ project: "demo", projectDir: dir, agent: "kimi", sessionId: first.id, transcriptPath: first.transcriptPath, env: process.env });
  loadPendingHandoff("demo", { freshSession: claimant, dir: handoffs });
  const recap = () => completeHandoffRecap({ sessionId: first.id, transcriptPath: first.transcriptPath, dir: handoffs });
  assert.equal(recap().recapped, false);
  appendFileSync(first.transcriptPath, jsonl([rows[5]]));
  assert.equal(recap().recapped, false);
  appendFileSync(first.transcriptPath, jsonl([rows[3]]));
  assert.equal(recap().recapped, false);
  appendFileSync(first.transcriptPath, jsonl([rows[4]]));
  assert.equal(recap().recapped, true);
});

for (const failure of ["", "claim", "recap", "login"]) {
  test(`Kimi transaction holds or restores Claude: ${failure || "success"}`, async () => {
    const base = join(home, `transaction-${failure || "success"}`); mkdirSync(base);
    const file = join(base, "demo-1.json"); writeFileSync(file, JSON.stringify({ id: "demo-1", consumed: false, states: [] }));
    let time = 0, saves = 0; const opened = [];
    const runtime = { lockDirectory: base, deadlines: { boundary: 30, recap: 30 }, now: () => time,
      sleep: async () => { time += 10; }, status: async () => "idle", progress: async () => {},
      previous: async () => ({ agent: "claude", id: "before" }), writeHandoff: async () => file,
      fence: async () => {}, unfence: async () => {}, stop: async () => {},
      ready: async () => failure === "login" ? "no provider login" : "ready",
      open: async choice => opened.push(choice.agent), releaseHandoff: async () => releaseHandoffClaim(file),
      kickoff: async agent => {
        if (agent === "kimi" && failure === "claim") return;
        const record = JSON.parse(readFileSync(file));
        record.claim = { agent, session_id: `${agent}-new`, token: "fixture" };
        if (agent === "claude" || failure !== "recap") {
          record.consumed = true; record.consumedBy = record.claim;
          record.states.push({ state: "recapped", by: record.claim.session_id });
        }
        writeFileSync(file, JSON.stringify(record));
      }, save: async () => { saves++; } };
    const result = await switchOrchestrator({ project: "demo", agent: "kimi" }, runtime);
    assert.equal(result.ok, !failure); assert.equal(saves, failure ? 0 : 1);
    assert.equal(opened.at(-1), failure ? "claude" : "kimi");
    if (failure) assert.equal(result.rolledBack, true);
  });
}

test("recorder registers Kimi and consumes recap before the provider exits", async () => {
  const native = session("recorded-kimi");
  const handoffs = join(process.env.AGENT_BUS_DIR, "handoffs"); mkdirSync(handoffs, { recursive: true });
  const file = join(handoffs, "demo-2.json");
  writeFileSync(file, JSON.stringify({ id: "demo-2", project: dir, consumed: false, summary: "## READ FIRST\ncontext.md" }));
  const script = join(home, "provider-stub.mjs");
  writeFileSync(script, `import { appendFileSync, readFileSync } from 'node:fs';
    import { loadPendingHandoff } from ${JSON.stringify(join(root, "hooks/lib/handoff-claims.mjs"))};
    loadPendingHandoff('demo', { dir: ${JSON.stringify(handoffs)}, freshSession: { agent: 'kimi', session_id: '${native.id}', transcript_path: ${JSON.stringify(native.transcriptPath)} } });
    appendFileSync(${JSON.stringify(native.transcriptPath)}, ${JSON.stringify(jsonl(rows.slice(2)))});
    const until = Date.now() + 7000;
    const timer = setInterval(() => {
      if (JSON.parse(readFileSync(${JSON.stringify(file)})).consumed) { clearInterval(timer); process.exit(0); }
      if (Date.now() > until) { clearInterval(timer); process.exit(3); }
    }, 100);
  `);
  // A resumed session must still run the recorder, even when its native id was already known.
  assert.equal(await runRecordedKimi({ ...ctx, id: native.id }, [process.execPath, script]), 0);
  assert.equal(JSON.parse(readFileSync(file)).consumed, true);
  assert.match(readFileSync(join(process.env.AGENT_BUS_DIR, "orch-sessions.txt"), "utf8"), /recorded-kimi.*kimi/);
  assert.equal(existsSync(join(store, "sessions/wd_fixture/recorded-kimi/agents/main/wire.jsonl")), true);
});


test("switching away from Kimi writes an outgoing handoff from public wire messages", async () => {
  writeFileSync(first.transcriptPath, fixture);
  const env = { ...process.env, TRANTOR_NO_SCROOGE: "1", TRANTOR_NO_HANDOFF_SPAWN: "1", RELAY_URL: "http://127.0.0.1:1", RELAY_PROJECT: "outgoing" };
  const result = await promisify(execFile)(process.execPath, [join(root, "bin/switch-handoff.mjs"), JSON.stringify({
    project: "outgoing", dir, previous: { agent: "kimi", id: first.id, transcriptPath: first.transcriptPath }, reason: "clicked",
  })], { env, cwd: dir, timeout: 15000 });
  const file = JSON.parse(result.stdout.trim().split("\n").at(-1)).file;
  const handoff = JSON.parse(readFileSync(file));
  assert.equal(handoff.agent, "kimi");
  assert.match(handoff.summary, /user: \[redacted\]/);
  assert.match(handoff.summary, /assistant: \[redacted\]/);
  assert.doesNotMatch(handoff.summary, /systemPrompt|thinkingEffort/);
});
