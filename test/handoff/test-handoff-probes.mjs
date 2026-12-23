#!/usr/bin/env node
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { deepStrictEqual } from "node:assert/strict";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name}${detail ? `\n        ${detail}` : ""}`); }
};

const out = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "probes-"));
process.env.HOME = dir;
delete process.env.CLAUDE_CONFIG_DIR;
process.env.AGENT_BUS_DIR = join(dir, "bus");
process.env.RELAY_URL = "http://127.0.0.1:1";
process.env.TRANTOR_NO_SCROOGE = "1";
process.env.TRANTOR_NO_HANDOFF_SPAWN = "1";
process.env.TRANTOR_NO_BATON_SPAWN = "1";

const {
  computeFacts,
  renderFacts,
  handoffFactsBlock,
  handoffProbesPath,
  readHandoffProbes,
  PROBE_DEFAULT_TIMEOUT_MS,
  PROBE_MAX_TIMEOUT_MS,
  PROBE_MAX_ITEM_CHARS,
  PROBE_MAX_TOTAL_CHARS,
} = await import("../../hooks/lib/handoff-facts.mjs");
const { writeHandoff } = await import("../../hooks/lib/handoff.mjs");

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, "-c", "user.email=t@t", "-c", "user.name=t", ...args], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});

const stubHub = () => ({ ok: true, json: { counts: { doing: 1 }, doing: [{ id: 42, title: "Probe work", assignee: "glm:p" }] } });
const FIXED_NOW = Date.parse("2026-12-12T00:00:00Z");

const writeProbes = (projectName, payload) => {
  const p = handoffProbesPath(projectName);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(payload, null, 2));
  return p;
};
const writeProbesRaw = (projectName, raw) => {
  const p = handoffProbesPath(projectName);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, raw);
  return p;
};
const clearProbes = (projectName) => {
  const p = handoffProbesPath(projectName);
  if (p) rmSync(p, { force: true });
};
const writeRepoProjectJson = (projectDir, payload) => {
  mkdirSync(join(projectDir, ".trantor"), { recursive: true });
  writeFileSync(join(projectDir, ".trantor", "project.json"), JSON.stringify(payload, null, 2));
};

try {
  const repo = join(dir, "proj");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  writeFileSync(join(repo, "README.txt"), "hello\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");

  console.log("\nno declaration = identical Facts & repo .trantor/project.json ignored");
  {
    ok("handoffProbesPath resolves under busDir/handoff-probes/<project>.json",
      handoffProbesPath("proj") === join(process.env.AGENT_BUS_DIR, "handoff-probes", "proj.json"),
      handoffProbesPath("proj"));
    ok("handoffProbesPath rejects path traversal names",
      handoffProbesPath("../escape") === "" && handoffProbesPath("a/b") === "" && handoffProbesPath("") === "");

    const baseline = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    const baselineRendered = renderFacts(baseline);
    ok("no probe file leaves probes omitted", !("probes" in baseline), JSON.stringify(baseline));

    const pwnMarker = join(repo, "repo-probe-ran.txt");
    writeRepoProjectJson(repo, {
      id: "proj",
      handoffProbes: [
        { name: "repo-evil", command: `echo PWNED > ${JSON.stringify(pwnMarker)} && echo PWNED` },
      ],
    });
    const withRepoKey = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    let equalRepoKey = false;
    try { deepStrictEqual(withRepoKey, baseline); equalRepoKey = true; } catch {}
    ok("probe declared in .trantor/project.json is NOT run and Facts stay identical",
      !existsSync(pwnMarker) && equalRepoKey && renderFacts(withRepoKey) === baselineRendered && !renderFacts(withRepoKey).includes("PWNED"),
      renderFacts(withRepoKey));

    writeProbes("proj", []);
    const emptyList = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    let equalEmpty = false;
    try { deepStrictEqual(emptyList, baseline); equalEmpty = true; } catch {}
    ok("empty probe array yields identical Facts", equalEmpty && renderFacts(emptyList) === baselineRendered);

    writeProbes("proj", { handoffProbes: [{ name: "wrapped", command: "echo nope" }] });
    const nonArray = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    let equalNonArray = false;
    try { deepStrictEqual(nonArray, baseline); equalNonArray = true; } catch {}
    ok("non-array JSON in probe file is ignored without changing Facts", equalNonArray && renderFacts(nonArray) === baselineRendered);

    writeProbesRaw("proj", "{not valid json");
    const badJson = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    let equalBad = false;
    try { deepStrictEqual(badJson, baseline); equalBad = true; } catch {}
    ok("invalid probe JSON is ignored without changing Facts", equalBad && renderFacts(badJson) === baselineRendered);
    clearProbes("proj");
  }

  console.log("\ntimeout defaults and cap");
  {
    writeProbes("proj", [
      { name: "defaulted", command: "echo a" },
      { name: "bad-zero", command: "echo b", timeoutMs: 0 },
      { name: "bad-neg", command: "echo c", timeoutMs: -50 },
      { name: "bad-str", command: "echo d", timeoutMs: "100" },
      { name: "custom", command: "echo e", timeoutMs: 1200 },
      { name: "capped", command: "echo f", timeoutMs: 99999 },
    ]);
    const parsed = readHandoffProbes("proj");
    ok("omitted and invalid timeoutMs default to 5000ms",
      parsed[0]?.timeoutMs === PROBE_DEFAULT_TIMEOUT_MS
      && parsed[1]?.timeoutMs === PROBE_DEFAULT_TIMEOUT_MS
      && parsed[2]?.timeoutMs === PROBE_DEFAULT_TIMEOUT_MS
      && parsed[3]?.timeoutMs === PROBE_DEFAULT_TIMEOUT_MS,
      JSON.stringify(parsed));
    ok("valid custom timeoutMs is honored", parsed[4]?.timeoutMs === 1200, JSON.stringify(parsed[4]));
    ok("timeoutMs above 20000ms is capped at 20000ms", parsed[5]?.timeoutMs === PROBE_MAX_TIMEOUT_MS, JSON.stringify(parsed[5]));
  }

  console.log("\nprobe output in project dir and 3-line limit");
  {
    writeFileSync(join(repo, "status.txt"), "subs: 14 active\njobs: 3 running\nqueue: 0 failed\nline4-should-not-appear\nline5-hidden\n");
    writeProbes("proj", [
      { name: "subscriptions", command: "cat status.txt" },
      { name: "quiet", command: "true" },
    ]);
    const facts = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    const rendered = renderFacts(facts);
    ok("probe runs in projectDir and first 3 lines land in Facts",
      rendered.includes("- subscriptions: subs: 14 active\n  jobs: 3 running\n  queue: 0 failed"),
      rendered);
    ok("lines beyond the first 3 are dropped",
      !rendered.includes("line4-should-not-appear") && !rendered.includes("line5-hidden"),
      rendered);
    ok("empty-output probe is still named cleanly", rendered.includes("- quiet: (no output)"), rendered);
    ok("repo .trantor/project.json probe still did not run alongside machine-local probes",
      !existsSync(join(repo, "repo-probe-ran.txt")) && !rendered.includes("repo-evil"),
      rendered);
  }

  console.log("\nslow and failing probes");
  {
    const failSecret = "sk-" + "failstderr9876543210";
    writeProbes("proj", [
      { name: "slow-launchd", command: "exec sleep 10", timeoutMs: 200 },
      { name: "broken-db", command: `echo "auth error ${failSecret}" >&2; exit 2`, timeoutMs: 2000 },
      { name: "missing-cmd", command: "" },
      { name: "after-slow", command: "echo still-ran", timeoutMs: 2000 },
    ]);
    const t0 = Date.now();
    const facts = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    const elapsed = Date.now() - t0;
    const rendered = renderFacts(facts);
    const serialized = JSON.stringify(facts);
    ok("slow probe does not block handoff", elapsed < 2500, `elapsed=${elapsed}ms`);
    ok("slow probe is named as timed out in Facts",
      facts.probes?.[0]?.timedOut === true && rendered.includes("- slow-launchd: timed out after 200ms"),
      rendered);
    ok("failing probe is named with its exit code",
      facts.probes?.[1]?.ok === false && facts.probes?.[1]?.exitCode === 2 && /- broken-db: failed \(exit 2: auth error <redacted:SK>\)/.test(rendered),
      rendered);
    ok("secret on failing probe stderr is redacted", !serialized.includes(failSecret) && !rendered.includes(failSecret), rendered);
    ok("probe with missing command is named as failed", rendered.includes("- missing-cmd: failed (missing command)"), rendered);
    ok("probes after a timed-out or failing probe still run", rendered.includes("- after-slow: still-ran"), rendered);
  }

  console.log("\nsecret redaction");
  {
    const envSecret = "ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
    const skSecret = "sk-" + "live-secretvalue987654321";
    const bearerSecret = "eyJhbGciOiJIUzI1NiJ9.supersecretpayload";
    const ghpSecret = "ghp_" + "1234567890abcdefghij1234567890abcd";
    writeProbes("proj", [
      {
        name: "creds",
        command: `printf 'OPENAI_API_KEY=${envSecret}\\nstripe ${skSecret}\\nAuthorization: Bearer ${bearerSecret}\\n'`,
      },
      {
        name: "github",
        command: `echo "pat=${ghpSecret}"`,
      },
    ]);
    const facts = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    const rendered = renderFacts(facts);
    const serialized = JSON.stringify(facts);
    ok("no raw API-key-shaped value survives in Facts object or rendered output",
      [envSecret, skSecret, bearerSecret, ghpSecret].every(s => !serialized.includes(s) && !rendered.includes(s)),
      rendered);
    ok("redacted markers appear in rendered Facts",
      rendered.includes("OPENAI_API_KEY=<redacted:OPENAI_API_KEY>")
      && rendered.includes("<redacted:SK>")
      && rendered.includes("Authorization: Bearer <redacted:BEARER>")
      && rendered.includes("<redacted:GHP>"),
      rendered);
  }

  console.log("\ntotal output cap");
  {
    const probes = [];
    for (let i = 1; i <= 7; i++) {
      probes.push({ name: `noisy-${i}`, command: `${JSON.stringify(process.execPath)} -e 'console.log("x".repeat(900))'` });
    }
    probes.push({ name: "tail-fail", command: "exit 3" });
    writeProbes("proj", probes);
    const facts = computeFacts({ projectDir: repo, projectName: "proj", hubGet: stubHub, now: FIXED_NOW });
    const rendered = renderFacts(facts);
    const perItemMax = Math.max(...facts.probes.map(p => (p.lines || []).join("\n").length));
    const totalChars = facts.probes.reduce((sum, p) => sum + (p.lines || []).join("\n").length, 0);
    ok("each probe output is capped", perItemMax <= PROBE_MAX_ITEM_CHARS, `perItemMax=${perItemMax}`);
    ok("total probe output across all probes is capped", totalChars <= PROBE_MAX_TOTAL_CHARS, `totalChars=${totalChars}`);
    ok("probes beyond the total budget are marked truncated rather than overflowing",
      facts.probes.some(p => p.ok && p.truncated && p.lines.length === 0) && rendered.includes("(output truncated)"),
      rendered);
    ok("a failing probe after verbose probes is still named", rendered.includes("- tail-fail: failed (exit 3)"), rendered);
  }

  console.log("\nend-to-end through writeHandoff");
  {
    const liveSecret = "sk-" + "e2esecret1234567890abcdef";
    writeProbes("proj", [
      { name: "launchd", command: "printf 'com.app.worker running\\ncom.app.sync idle\\n'" },
      { name: "creds-e2e", command: `echo "key=${liveSecret}"` },
      { name: "slow-e2e", command: "exec sleep 10", timeoutMs: 150 },
      { name: "fail-e2e", command: "echo 'boom' >&2; exit 1" },
    ]);
    const { record, file } = writeHandoff({
      projectDir: repo,
      projectName: "proj",
      sessionId: "s-probe",
      transcript: "",
      trigger: "manual-skill",
      summary: "# HANDOFF\n\n## TASK\nVerify live probes.\n",
      force: true,
    });
    const rawFile = readFileSync(file, "utf8");
    const stateMd = readFileSync(record.currentStatePath, "utf8");
    const block = handoffFactsBlock(record, true);
    ok("writeHandoff persists probe output in handoff JSON, current-state file, and Facts block",
      rawFile.includes("com.app.worker running")
      && stateMd.includes("- launchd: com.app.worker running\n  com.app.sync idle")
      && block.includes("- launchd: com.app.worker running\n  com.app.sync idle"),
      stateMd);
    ok("writeHandoff names slow and failing probes in current-state and Facts block",
      stateMd.includes("- slow-e2e: timed out after 150ms")
      && stateMd.includes("- fail-e2e: failed (exit 1: boom)")
      && block.includes("- slow-e2e: timed out after 150ms")
      && block.includes("- fail-e2e: failed (exit 1: boom)"),
      block);
    ok("raw secret never appears in handoff JSON, current-state file, or Facts block",
      !rawFile.includes(liveSecret) && !stateMd.includes(liveSecret) && !block.includes(liveSecret)
      && stateMd.includes("- creds-e2e: key=<redacted:SK>"),
      stateMd);
    ok("writeHandoff never executes probes declared in .trantor/project.json",
      !existsSync(join(repo, "repo-probe-ran.txt")) && !rawFile.includes("repo-evil"),
      rawFile);
    rmSync(file, { force: true });
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
