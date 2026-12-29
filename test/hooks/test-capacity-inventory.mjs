#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { providerBudgetState } from "../../lib/capacity.mjs";
import {
  agentForProvider,
  formatAlternativeHint,
  formatCapacityInventory,
  formatCapacityUnavailable,
  localProviderIssue,
  MAX_INVENTORY_LINES,
  providerForSpec,
  remoteAlternatives,
  statusSource,
} from "../../lib/capacity-inventory.mjs";
import { createContext } from "../../bin/crew/core.mjs";
import { usableMachinesFromCapacity } from "../../lib/kimi-auth.mjs";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const OUT = join(ROOT, ".agent-bus-out");
mkdirSync(OUT, { recursive: true });

function mkScratch(t, prefix = "cap-inv-") {
  const dir = realpathSync(mkdtempSync(join(OUT, prefix)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runAsync(script, args, { env, cwd = ROOT, stdin = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, script), ...args], {
      cwd,
      env,
      stdio: [stdin == null ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
    if (stdin != null) child.stdin.end(stdin);
  });
}

function mkStubBin(dir, scripts) {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of Object.entries(scripts)) {
    const file = join(bin, name);
    writeFileSync(file, body);
    chmodSync(file, 0o755);
  }
  return bin;
}

function mkFixtureCapacity(nowMs) {
  return {
    ts: nowMs,
    machines: [
      { machine: "Workstation-A", seats: 1, seatsOnline: 1, maxSeats: 2, heartbeat: true, stale: false },
      { machine: "remotehost", seats: 2, seatsOnline: 2, maxSeats: 6, cores: 16, cpuPct: 18, heartbeat: true, stale: false },
      { machine: "full-box", seats: 2, seatsOnline: 2, maxSeats: 2, cores: 4, cpuPct: 60, heartbeat: true, stale: false },
    ],
    budgets: {
      snapshots: [
        {
          machine: "remotehost",
          ts: nowMs - 20_000,
          ageMs: 20_000,
          providers: [
            { provider: "kimi", label: "Kimi Code", kind: "quota", ok: true, via: "oauth", remainingPct: 75, low: false },
            { provider: "codex", label: "Codex", kind: "windows", ok: true, via: "codex login", windows: [{ name: "5h", usedPct: 15 }, { name: "7d", usedPct: 20 }], low: false },
            { provider: "zai", label: "Z.ai (GLM)", kind: "quota", ok: true, via: "ZAI_API_KEY", remainingPct: 88, low: false },
            { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, via: "DEEPSEEK_API_KEY", remaining: 13.2, currency: "USD", low: false },
          ],
        },
        {
          machine: "full-box",
          ts: nowMs - 15_000,
          ageMs: 15_000,
          providers: [
            { provider: "codex", label: "Codex", kind: "windows", ok: true, via: "codex login", windows: [{ name: "5h", usedPct: 5 }], low: false },
          ],
        },
        {
          machine: "Workstation-A",
          ts: nowMs - 5_000,
          ageMs: 5_000,
          providers: [
            { provider: "claude", label: "Claude", kind: "windows", ok: true, via: "oauth", windows: [{ name: "5h", usedPct: 90 }], low: true },
            { provider: "kimi", label: "Kimi Code", kind: "quota", ok: false, via: "oauth", error: "Kimi is signed out here" },
            { provider: "codex", label: "Codex", kind: "windows", ok: true, via: "codex login", windows: [{ name: "5h", usedPct: 100, resetsAt: nowMs + 7_200_000 }], low: true },
            { provider: "zai", label: "Z.ai (GLM)", kind: "quota", ok: true, via: "ZAI_API_KEY", remainingPct: 0, resetTime: nowMs + 3_600_000, low: true },
          ],
        },
      ],
      providers: [
        { provider: "claude", label: "Claude", kind: "windows", ok: true, machine: "Workstation-A", windows: [{ name: "5h", usedPct: 90 }], low: true },
        { provider: "kimi", label: "Kimi Code", kind: "quota", ok: false, machine: "Workstation-A", via: "oauth", error: "Kimi is signed out here" },
        { provider: "codex", label: "Codex", kind: "windows", ok: true, machine: "Workstation-A", windows: [{ name: "5h", usedPct: 100, resetsAt: nowMs + 7_200_000 }], low: true },
        { provider: "zai", label: "Z.ai (GLM)", kind: "quota", ok: true, machine: "Workstation-A", remainingPct: 0, resetTime: nowMs + 3_600_000, low: true },
        { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, machine: "remotehost", remaining: 13.2, currency: "USD", low: false },
      ],
    },
  };
}

test("unit: fixture capacity formatting, quota classification, provider aliases, v1 overlay, line cap and alternatives", async (t) => {
  const nowMs = 1_796_500_000_000;
  const fixture = mkFixtureCapacity(nowMs);

  assert.equal(providerForSpec("glm"), "zai");
  assert.equal(providerForSpec("glm:zai-coding-plan/glm-5.4"), "zai");
  assert.equal(providerForSpec("codex:gpt-5.4"), "codex");
  assert.equal(providerForSpec("dsh"), "deepseek");
  assert.equal(agentForProvider("zai"), "glm");

  const lines = formatCapacityInventory(fixture, { localNames: ["Workstation-A"], nowMs });
  const text = lines.join("\n");
  assert.ok(lines.length <= MAX_INVENTORY_LINES, `expected <= ${MAX_INVENTORY_LINES} lines, got ${lines.length}`);
  assert.match(text, /Workstation-A \(this machine, 1\/2 free\): claude \(5h 90% used, low\) — `trantor up claude`/);
  assert.doesNotMatch(lines.find(l => l.includes("Workstation-A")) || "", /\bkimi\b|\bcodex\b/);
  const remotehostLine = lines.find(l => l.includes("remotehost")) || "";
  assert.match(remotehostLine, /remotehost \(4\/6 free\):/);
  assert.match(remotehostLine, /codex \(5h 15% used, 7d 20% used\)/);
  assert.match(remotehostLine, /kimi \(75% left\)/);
  assert.match(remotehostLine, /glm \(88% left\)/);
  assert.match(remotehostLine, /deepseek \(\$13\.20\)/);
  assert.match(remotehostLine, /`trantor up --machine remotehost codex`/);
  assert.equal(lines.some(l => l.includes("full-box")), false, "full machines must be omitted");

  const kimiApiKey = providerBudgetState({ provider: "kimi", ok: true, via: "KIMI_API_KEY", remainingPct: 90 }, { nowMs });
  assert.equal(kimiApiKey.usable, false);

  const pastReset = providerBudgetState({ provider: "codex", kind: "windows", ok: true, windows: [{ name: "5h", usedPct: 100, resetsAt: nowMs - 60_000 }] }, { nowMs });
  assert.equal(pastReset.usable, true, "expired reset window is no longer out of quota");

  const futureReset = providerBudgetState({ provider: "codex", kind: "windows", ok: true, windows: [{ name: "5h", usedPct: 100, resetsAt: nowMs + 3_600_000 }] }, { nowMs });
  assert.equal(futureReset.usable, false);
  assert.equal(futureReset.state, "out_of_quota");

  const legacyFixture = {
    ts: nowMs,
    machines: [{ machine: "remotehost", seats: 1, seatsOnline: 1 }],
    budgets: {
      snapshots: [
        { machine: "remotehost", providers: [{ provider: "kimi", ok: true, via: "oauth" }] },
        { machine: "Workstation-A", providers: [{ provider: "kimi", ok: false, via: "oauth" }] },
      ],
      providers: [
        { provider: "kimi", ok: false, machine: "Workstation-A", via: "oauth", error: "signed out" },
      ],
    },
  };
  const v1Overlay = {
    schemaVersion: 1,
    snapshot: {
      machines: [{ id: "remotehost", maxSeats: 6, activeSeats: 1 }],
    },
  };
  const legacyText = formatCapacityInventory(legacyFixture, { v1: v1Overlay, localNames: ["Workstation-A"], nowMs }).join("\n");
  assert.match(legacyText, /remotehost \(5\/6 free\): kimi \(ok\) — `trantor up --machine remotehost kimi`/);

  const manyMachines = {
    ts: nowMs,
    machines: Array.from({ length: 12 }, (_, i) => ({ machine: `node-${String(i + 1).padStart(2, "0")}`, seatsOnline: 1, maxSeats: 4 })),
    budgets: {
      snapshots: Array.from({ length: 12 }, (_, i) => ({
        machine: `node-${String(i + 1).padStart(2, "0")}`,
        providers: [{ provider: "kimi", kind: "quota", ok: true, via: "oauth", remainingPct: 60 }],
      })),
    },
  };
  const cappedLines = formatCapacityInventory(manyMachines, { nowMs });
  assert.equal(cappedLines.length, MAX_INVENTORY_LINES);
  assert.match(cappedLines.at(-1), /more machine\(s\)/);

  const unavail = formatCapacityUnavailable("hub unreachable");
  assert.equal(unavail.length, 1);
  assert.match(unavail[0], /Capacity: unavailable \(hub unreachable\)/);

  const generic = usableMachinesFromCapacity(fixture, "codex", { exclude: ["Workstation-A"], classify: providerBudgetState, nowMs });
  assert.deepEqual(generic.map(a => a.machine), ["remotehost"]);
  const alts = remoteAlternatives(fixture, "codex", { exclude: ["Workstation-A"], nowMs });
  assert.deepEqual(alts.map(a => a.machine), ["remotehost"]);
  assert.equal(alts[0].command, "trantor up --machine remotehost codex");
  const hint = formatAlternativeHint({ spec: "codex", state: "out_of_quota", detail: "5h 100% used" }, alts);
  assert.match(hint, /codex is out of quota on this machine \(5h 100% used\); usable on remotehost \(5h 15% used, 7d 20% used\) — run: trantor up --machine remotehost codex/);

  const unitHome = mkScratch(t, "unit-codex-");
  mkdirSync(join(unitHome, ".codex"), { recursive: true });
  writeFileSync(join(unitHome, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "live-codex" } }));
  const issue = await localProviderIssue("codex", { capacity: fixture, localNames: ["Workstation-A"], home: unitHome, env: {}, nowMs });
  assert.equal(issue?.state, "out_of_quota");
});

test("the sign-in check looks at this person's keychain also for the environment `trantor up` hands on", () => {
  const ctx = createContext("up");
  assert.notEqual(ctx.env, process.env, "up hands on a copy");
  assert.equal("home" in statusSource(homedir(), ctx.env), false, "a home would switch the keychain off");
  assert.deepEqual(statusSource(homedir(), process.env), {});
  assert.equal(statusSource("/drill/home", { ...process.env }).home, "/drill/home");
});

test("SessionStart: orchestrator gets capacity inventory (fresh project + stale rows + hub down + 500), seats never do", async (t) => {
  const dir = mkScratch(t, "ss-cap-");
  const proj = `ss-cap-proj-${process.pid}`;
  const projDir = join(dir, proj);
  const home = join(dir, "home");
  const busDir = join(dir, "bus");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(busDir, { recursive: true });
  writeFileSync(join(busDir, "config.json"), JSON.stringify({ machineLabel: "workstation-a" }));

  const nowMs = Date.now();
  let mode = "ok";
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://hub");
    const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (url.pathname === "/register") return send(200, { ok: true });
    if (url.pathname === "/peers") return send(200, { peers: [] });
    if (url.pathname === "/grants") return send(200, { grants: [] });
    if (url.pathname === "/catchup") return send(200, { total: 0 });
    if (url.pathname === "/capacity") {
      if (mode === "error") return send(500, { error: "capacity exploded" });
      if (url.searchParams.get("version") === "1") {
        return send(200, {
          schemaVersion: 1,
          snapshotId: "s-fixture",
          snapshot: {
            machines: [
              { id: "workstation-a", maxSeats: 2, activeSeats: 1 },
              { id: "remotehost", maxSeats: 6, activeSeats: 2 },
              { id: "full-box", maxSeats: 2, activeSeats: 2 },
            ],
          },
        });
      }
      const fixture = mkFixtureCapacity(nowMs);
      fixture.machines[0].machine = "workstation-a";
      fixture.budgets.snapshots[2].machine = "workstation-a";
      fixture.budgets.providers = fixture.budgets.providers.map(p => (p.machine === "Workstation-A" ? { ...p, machine: "workstation-a" } : p));
      return send(200, fixture);
    }
    return send(200, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const hubUrl = `http://127.0.0.1:${server.address().port}`;

  const runHook = async (extraEnv = {}) => {
    const env = drillEnv({
      HOME: home,
      AGENT_BUS_DIR: busDir,
      RELAY_DATA_DIR: busDir,
      CLAUDE_PROJECT_DIR: projDir,
      RELAY_PROJECT: proj,
      RELAY_SESSION: `workstation-a:${proj}`,
      RELAY_URL: hubUrl,
      TRANTOR_NO_UPDATE_CHECK: "1",
      TRANTOR_NO_BALANCE_CHECK: "1",
      ...extraEnv,
    });
    const res = await runAsync("hooks/sessionstart.mjs", [], {
      env,
      stdin: JSON.stringify({ source: "startup", session_id: "sid-1", cwd: projDir }),
    });
    const parsed = JSON.parse(res.stdout || "{}");
    return { ...res, ctx: parsed?.hookSpecificOutput?.additionalContext || "" };
  };

  const freshOrch = await runHook({ TRANTOR_ORCH: proj });
  assert.equal(freshOrch.status, 0, freshOrch.stderr);
  const resBlock = (freshOrch.ctx.match(/<trantor-resources>\n([\s\S]*?)\n<\/trantor-resources>/) || [])[1] || "";
  assert.ok(resBlock, `expected <trantor-resources> for fresh orchestrator, got: ${freshOrch.ctx}`);
  assert.match(resBlock, new RegExp(`No live crew for "${proj}"`));
  assert.match(resBlock, /Capacity \(hub\):/);
  assert.match(resBlock, /remotehost \(4\/6 free\):.*codex \(5h 15% used, 7d 20% used\).*kimi \(75% left\).*glm \(88% left\).*`trantor up --machine remotehost codex`/);
  assert.match(resBlock, /workstation-a \(this machine, 1\/2 free\): claude \(5h 90% used, low\) — `trantor up claude`/);
  assert.equal(resBlock.includes("full-box"), false);
  const capLines = resBlock.slice(resBlock.indexOf("Capacity (hub):")).split("\n");
  assert.ok(capLines.length <= MAX_INVENTORY_LINES, `inventory exceeded ${MAX_INVENTORY_LINES} lines: ${capLines.length}`);

  writeFileSync(join(busDir, "crew-windows.txt"), `${proj}\twin\tcodex\tdead-win\n`);
  const staleOrch = await runHook({ TRANTOR_ORCH: proj });
  assert.equal(staleOrch.status, 0, staleOrch.stderr);
  const staleBlock = (staleOrch.ctx.match(/<trantor-resources>\n([\s\S]*?)\n<\/trantor-resources>/) || [])[1] || "";
  assert.match(staleBlock, /stale tracking row\(s\) exist from a prior session/);
  assert.match(staleBlock, /trantor up --machine remotehost codex/);

  const seatPrint = await runHook({ CLAUDE_CODE_ENTRYPOINT: "sdk-cli", RELAY_AGENT: "codex" });
  assert.equal(seatPrint.status, 0);
  assert.equal(seatPrint.ctx.includes("Capacity (hub):"), false);

  const seatWithLeakedBadge = await runHook({ TRANTOR_ORCH: proj, RELAY_AGENT: "codex" });
  assert.equal(seatWithLeakedBadge.status, 0);
  assert.equal(seatWithLeakedBadge.ctx.includes("Capacity (hub):"), false);

  const nonOrch = await runHook({});
  assert.equal(nonOrch.status, 0);
  assert.equal(nonOrch.ctx.includes("Capacity (hub):"), false);

  rmSync(join(busDir, "crew-windows.txt"), { force: true });
  const downOrch = await runHook({ TRANTOR_ORCH: proj, RELAY_URL: "http://127.0.0.1:1" });
  assert.equal(downOrch.status, 0, downOrch.stderr);
  const downBlock = (downOrch.ctx.match(/<trantor-resources>\n([\s\S]*?)\n<\/trantor-resources>/) || [])[1] || "";
  const downCapLines = downBlock.split("\n").filter(l => l.startsWith("Capacity:"));
  assert.equal(downCapLines.length, 1, `expected 1 fail-open line, got: ${downBlock}`);
  assert.match(downCapLines[0], /hub unreachable/);

  mode = "error";
  const errOrch = await runHook({ TRANTOR_ORCH: proj });
  assert.equal(errOrch.status, 0, errOrch.stderr);
  const errBlock = (errOrch.ctx.match(/<trantor-resources>\n([\s\S]*?)\n<\/trantor-resources>/) || [])[1] || "";
  const errCapLines = errBlock.split("\n").filter(l => l.startsWith("Capacity:"));
  assert.equal(errCapLines.length, 1, `expected 1 fail-open line on HTTP 500, got: ${errBlock}`);
  assert.match(errCapLines[0], /HTTP 500/);
});

test("real hub GET /capacity preserves per-machine quota states across snapshots for SessionStart", async (t) => {
  const dir = mkScratch(t, "real-hub-cap-");
  const hub = await startTestHub({ dir: join(dir, "hub"), env: { RELAY_AUTH: "off" } });
  t.after(() => hub.stop());
  const now = Date.now();
  const post = (path, body) => fetch(`${hub.base}${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  await post("/machines/health", { machine: "remotehost", cpuPct: 12, memUsed: 4e9, memTotal: 16e9, cores: 8 });
  await post("/balances", {
    machine: "remotehost", ts: now - 10_000, by: "remotehost:p",
    balances: [
      { provider: "kimi", label: "Kimi Code", kind: "quota", ok: true, via: "oauth", remainingPct: 80 },
      { provider: "codex", label: "Codex", kind: "windows", ok: true, via: "codex login", windows: [{ name: "5h", usedPct: 12 }] },
    ],
  });
  await post("/balances", {
    machine: "workstation-a", ts: now, by: "workstation-a:p",
    balances: [
      { provider: "kimi", label: "Kimi Code", kind: "quota", ok: false, via: "oauth", error: "signed out" },
      { provider: "codex", label: "Codex", kind: "windows", ok: true, via: "codex login", windows: [{ name: "5h", usedPct: 100, resetsAt: now + 3_600_000 }] },
    ],
  });

  const proj = `real-cap-${process.pid}`;
  const projDir = join(dir, proj);
  const home = join(dir, "home");
  const busDir = join(dir, "bus");
  mkdirSync(projDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(busDir, { recursive: true });
  writeFileSync(join(busDir, "config.json"), JSON.stringify({ url: hub.base, machineLabel: "workstation-a" }));

  const res = await runAsync("hooks/sessionstart.mjs", [], {
    env: drillEnv({
      HOME: home, AGENT_BUS_DIR: busDir, RELAY_DATA_DIR: busDir,
      CLAUDE_PROJECT_DIR: projDir, RELAY_PROJECT: proj, RELAY_URL: hub.base,
      TRANTOR_ORCH: proj, TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_BALANCE_CHECK: "1",
    }),
    stdin: JSON.stringify({ source: "startup", session_id: "sid-real", cwd: projDir }),
  });
  assert.equal(res.status, 0, res.stderr);
  const ctx = JSON.parse(res.stdout || "{}")?.hookSpecificOutput?.additionalContext || "";
  assert.match(ctx, /remotehost \(0 seats online\): codex \(5h 12% used\), kimi \(80% left\) — `trantor up --machine remotehost codex`/);
});

test("trantor up: out-of-quota and signed-out providers point to the usable machine + command, and fail open when hub is down", async (t) => {
  const dir = mkScratch(t, "crew-up-cap-");
  const home = join(dir, "home");
  const repo = join(dir, "repo");
  const busDir = join(home, ".agent-bus");
  mkdirSync(repo, { recursive: true });
  mkdirSync(busDir, { recursive: true });
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "test@example.invalid"],
    ["config", "user.name", "Test"],
    ["commit", "--allow-empty", "-m", "init"],
  ]) {
    assert.equal(spawnSync("git", args, { cwd: repo, encoding: "utf8" }).status, 0);
  }

  const nowMs = Date.now();
  let capMode = "ok";
  const peers = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://hub");
    const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.method === "POST" && url.pathname === "/register") {
      let raw = "";
      req.on("data", c => { raw += c; });
      req.on("end", () => {
        try { const b = JSON.parse(raw); peers.push({ ...b, online: true, lastSeen: Date.now() }); } catch {}
        send(200, { ok: true });
      });
      return;
    }
    if (url.pathname === "/peers") return send(200, { peers });
    if (url.pathname === "/capacity") {
      if (capMode === "error") return send(500, { error: "capacity down" });
      const fixture = mkFixtureCapacity(nowMs);
      fixture.machines[0].machine = "workstation-a";
      fixture.budgets.snapshots[2].machine = "workstation-a";
      fixture.budgets.providers = fixture.budgets.providers.map(p => (p.machine === "Workstation-A" ? { ...p, machine: "workstation-a" } : p));
      if (capMode === "kimi-exhausted") {
        fixture.budgets.snapshots[2].providers[1] = {
          provider: "kimi", label: "Kimi Code", kind: "quota", ok: true, via: "oauth", remainingPct: 0, resetTime: nowMs + 3_600_000,
        };
      }
      return send(200, fixture);
    }
    return send(200, {});
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const hubUrl = `http://127.0.0.1:${server.address().port}`;

  writeFileSync(join(busDir, "config.json"), JSON.stringify({ url: hubUrl, machineLabel: "workstation-a" }));
  const tmuxLog = join(dir, "tmux.log");
  const bin = mkStubBin(dir, {
    codex: "#!/bin/sh\nexit 0\n",
    kimi: "#!/bin/sh\nexit 0\n",
    opencode: "#!/bin/sh\necho zai-coding-plan/glm-5.4\n",
    python3: `#!/bin/sh\necho '{"qualified":"zai-coding-plan/glm-5.4"}'\n`,
    osascript: "#!/bin/sh\nexit 0\n",
    tmux: `#!${process.execPath}
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(tmuxLog)}, args.join(" ") + "\\n");
if (args[0] === "has-session") process.exit(1);
if (args[0] === "display-message") { console.log("%1"); process.exit(0); }
if (args[0] === "send-keys") {
  const cmd = args[3] || "";
  const m = /CREW_PERSONA=([^\\s]+)/.exec(cmd);
  const persona = (m ? m[1] : "codex").replace(/^['"]|['"]$/g, "");
  await fetch(${JSON.stringify(`${hubUrl}/register`)}, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session: persona + ":up-cap-drill", project: "up-cap-drill", kind: "agent", status: "idle" }),
  });
}
process.exit(0);
`,
  });

  const makeEnv = (extra = {}) => {
    const env = drillEnv({
      HOME: home,
      AGENT_BUS_DIR: busDir,
      PATH: `${bin}:/usr/bin:/bin`,
      RELAY_PROJECT: "up-cap-drill",
      RELAY_URL: hubUrl,
      CREW_MUX: "tmux",
      CREW_NO_PROC_KILL: "1",
      TRANTOR_NO_KEYCHAIN: "1",
      TRANTOR_SECRETS_BACKEND: "none",
      ...extra,
    });
    for (const k of Object.keys(env)) {
      if ((k.endsWith("_API_KEY") || k.endsWith("_TOKEN")) && !(k in extra)) delete env[k];
    }
    return env;
  };

  // 1) codex signed out locally (no ~/.codex/auth.json) -> names remotehost + trantor up --machine remotehost codex
  const codexSignedOut = await runAsync("bin/crew.mjs", ["up", "codex"], { env: makeEnv(), cwd: repo });
  assert.equal(codexSignedOut.status, 1, codexSignedOut.stdout + codexSignedOut.stderr);
  assert.match(codexSignedOut.stderr, /codex is signed out on this machine; usable on remotehost \(5h 15% used, 7d 20% used\) — run: trantor up --machine remotehost codex/);
  assert.equal(existsSync(tmuxLog), false);

  // 2) codex signed in locally, but out of quota on this machine (5h 100% used) -> names remotehost + command (human & json)
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "live-codex" } }));
  const codexOut = await runAsync("bin/crew.mjs", ["up", "codex"], { env: makeEnv(), cwd: repo });
  assert.equal(codexOut.status, 1);
  assert.match(codexOut.stderr, /codex is out of quota on this machine \(5h 100% used.*usable on remotehost \(5h 15% used, 7d 20% used\) — run: trantor up --machine remotehost codex/);
  const codexOutJson = await runAsync("bin/crew.mjs", ["up", "codex", "--json"], { env: makeEnv(), cwd: repo });
  assert.equal(codexOutJson.status, 1);
  const parsedCodex = JSON.parse(codexOutJson.stdout);
  assert.equal(parsedCodex.ok, false);
  assert.match(parsedCodex.reason, /trantor up --machine remotehost codex/);
  assert.equal(parsedCodex.alternatives?.[0]?.machine, "remotehost");
  assert.equal(parsedCodex.alternatives?.[0]?.command, "trantor up --machine remotehost codex");
  assert.equal(existsSync(tmuxLog), false);

  // 3) glm (zai) out of quota locally -> names remotehost + trantor up --machine remotehost glm
  const glmOut = await runAsync("bin/crew.mjs", ["up", "glm"], { env: makeEnv({ ZAI_API_KEY: "live-zai" }), cwd: repo });
  assert.equal(glmOut.status, 1);
  assert.match(glmOut.stderr, /glm is out of quota on this machine \(0% left.*usable on remotehost \(88% left\) — run: trantor up --machine remotehost glm/);

  // 4) kimi signed out locally -> prints trantor up --machine remotehost kimi AND keeps signed-out error parity
  const kimiOut = await runAsync("bin/crew.mjs", ["up", "kimi"], { env: makeEnv(), cwd: repo });
  assert.equal(kimiOut.status, 1);
  assert.match(kimiOut.stdout, /kimi is signed out on this machine; usable on remotehost \(75% left\) — run: trantor up --machine remotehost kimi/);
  assert.match(kimiOut.stderr, /Kimi is signed out here \(signed in on remotehost;/);
  assert.equal(existsSync(tmuxLog), false);

  // 5) kimi signed in locally, but out of quota on this machine -> names remotehost + trantor up --machine remotehost kimi
  mkdirSync(join(home, ".kimi-code", "credentials"), { recursive: true });
  writeFileSync(join(home, ".kimi-code", "credentials", "kimi-code.json"), JSON.stringify({ access_token: "live-kimi", refresh_token: "ref" }));
  capMode = "kimi-exhausted";
  const kimiExhausted = await runAsync("bin/crew.mjs", ["up", "kimi"], { env: makeEnv(), cwd: repo });
  assert.equal(kimiExhausted.status, 1);
  assert.match(kimiExhausted.stderr, /kimi is out of quota on this machine \(0% left.*usable on remotehost \(75% left\) — run: trantor up --machine remotehost kimi/);
  assert.equal(existsSync(tmuxLog), false);

  // 6) hub-down / capacity-error fail-open: signed-out kimi still exits cleanly without crashing; signed-in codex launches
  rmSync(join(home, ".kimi-code", "credentials", "kimi-code.json"), { force: true });
  const kimiHubDown = await runAsync("bin/crew.mjs", ["up", "kimi"], { env: makeEnv({ RELAY_URL: "http://127.0.0.1:1" }), cwd: repo });
  assert.equal(kimiHubDown.status, 1);
  assert.match(kimiHubDown.stderr, /Kimi is signed out here[;(].*no token in/);
  assert.equal(kimiHubDown.stdout.trim(), "");

  capMode = "error";
  const codexCapDown = await runAsync("bin/crew.mjs", ["up", "codex", "--json"], { env: makeEnv(), cwd: repo });
  assert.equal(codexCapDown.status, 0, codexCapDown.stdout + codexCapDown.stderr);
  assert.equal(JSON.parse(codexCapDown.stdout).ok, true);
  assert.equal(existsSync(tmuxLog), true);
});
