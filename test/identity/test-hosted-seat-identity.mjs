#!/usr/bin/env node
// Hosted-seat identity drill (#5738). OpenCode's global MCP config is generated in a temp HOME,
// then the real MCP and runner talk to a recording hub. No live config, hub, or bus state is used.
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { eventually } from "../lib/waits.mjs";
import { endProcessesNaming } from "../lib/end-named.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "trantor-hosted-identity-"));
const home = join(work, "home");
const bus = join(home, ".agent-bus");
const repo = join(work, "repo");
const fakebin = join(work, "bin");
mkdirSync(bus, { recursive: true });
mkdirSync(repo, { recursive: true });
mkdirSync(fakebin, { recursive: true });

let pass = 0;
let fail = 0;
const ok = (name, condition, detail = "") => {
  console.log(`  ${condition ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  condition ? pass++ : fail++;
};

const opencode = join(fakebin, "opencode");
writeFileSync(opencode, "#!/bin/sh\nexit 0\n");
chmodSync(opencode, 0o755);
const configPath = join(home, ".config", "opencode", "opencode.json");
mkdirSync(join(home, ".config", "opencode"), { recursive: true });
writeFileSync(configPath, JSON.stringify({
  mcp: {
    relay: {
      type: "local", command: ["node", join(ROOT, "mcp.mjs")], enabled: true,
      environment: { RELAY_AGENT: "opencode", EXTRA_SENTINEL: "kept" },
    },
  },
}, null, 2));

const registrations = [];
const sends = [];
let pollQueue = [];
const hub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", chunk => { raw += chunk; });
  req.on("end", () => {
    const url = new URL(req.url, "http://test");
    const reply = body => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    let body = {};
    try { body = JSON.parse(raw || "{}"); } catch {}
    if (url.pathname === "/register") { registrations.push(body); return reply({ ok: true, peers: [] }); }
    if (url.pathname === "/send") { sends.push(body); return reply({ ok: true, id: sends.length }); }
    if (url.pathname === "/poll") {
      const messages = pollQueue.splice(0, 1);
      const since = Number(url.searchParams.get("since")) || 0;
      // The mock long-poll holds an empty answer briefly so the client does not spin.
      return setTimeout(() => reply({ messages, cursor: since + messages.length }), messages.length ? 0 : 30);
    }
    if (url.pathname === "/inbox") return reply({ messages: [], cursor: 0 });
    if (url.pathname === "/lessons") return reply({ lessons: [] });
    if (url.pathname === "/enroll") return reply({ ok: true });
    return reply({ ok: true });
  });
});
await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
const relayUrl = `http://127.0.0.1:${hub.address().port}`;

let mcp;
let runner;
try {
  console.log("# hosted OpenCode seat identity");

  const connected = spawnSync(process.execPath, [join(ROOT, "bin", "connect.mjs")], {
    cwd: ROOT,
    env: { ...drillEnv(), HOME: home, PATH: `${fakebin}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  ok("connect migrates the existing OpenCode relay entry", connected.status === 0 && /opencode\s+wired/.test(connected.stdout || ""), connected.stderr || connected.stdout);
  const config = JSON.parse(readFileSync(configPath, "utf8"));
  const configuredEnv = config.mcp.relay.environment;
  ok("the global config no longer pins RELAY_AGENT or RELAY_SESSION",
    !Object.hasOwn(configuredEnv, "RELAY_AGENT") && !Object.hasOwn(configuredEnv, "RELAY_SESSION"), JSON.stringify(configuredEnv));
  ok("OpenCode remains the fallback and unrelated config is preserved",
    configuredEnv.RELAY_AGENT_FALLBACK === "opencode" && configuredEnv.EXTRA_SENTINEL === "kept", JSON.stringify(configuredEnv));

  const mcpEnv = {
    ...drillEnv(),
    HOME: home,
    AGENT_BUS_DIR: bus,
    RELAY_URL: relayUrl,
    RELAY_AGENT: "qwen",
    RELAY_PROJECT: "identity-drill",
    RELAY_HEARTBEAT_MS: "600000",
    ...configuredEnv,
  };
  delete mcpEnv.RELAY_SESSION;
  mcp = spawn(process.execPath, [join(ROOT, "mcp.mjs")], { cwd: repo, env: mcpEnv, stdio: ["pipe", "pipe", "pipe"] });
  let rpcBuffer = "";
  const pending = new Map();
  mcp.stdout.on("data", chunk => {
    rpcBuffer += chunk;
    let newline;
    while ((newline = rpcBuffer.indexOf("\n")) >= 0) {
      const line = rpcBuffer.slice(0, newline);
      rpcBuffer = rpcBuffer.slice(newline + 1);
      try {
        const message = JSON.parse(line);
        if (message.id && pending.has(message.id)) {
          pending.get(message.id)(message);
          pending.delete(message.id);
        }
      } catch {}
    }
  });
  let rpcId = 0;
  const rpc = (method, params) => {
    const id = ++rpcId;
    const answer = new Promise(resolve => {
      pending.set(id, resolve);
    });
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return answer;
  };
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "identity-drill", version: "0" } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  await rpc("tools/call", { name: "relay_send", arguments: { to: "host:identity-drill", text: "identity proof" } });
  for (const [text, wake, expected] of [
    ["Contract #14520: fix threaded replies", undefined, "will wake the seat"],
    ["Yes. contract: fix threaded replies", undefined, "will wake the seat"],
    ["thanks, accepted", undefined, "reply — wakes the seat"],
    ["Contract #14520: context only", false, "batched — no turn"],
  ]) {
    const args = { to: "host:identity-drill", text, re: 35695 };
    if (wake === false) args.wake = wake;
    const reply = await rpc("tools/call", { name: "relay_send", arguments: args });
    ok(`threaded send reports delivery: ${text}`, reply.result?.content?.some(c => c.text?.includes(expected)), JSON.stringify(reply));
    ok("thread id reaches the hub", sends.some(m => m.text === text && m.re === 35695));
  }
  await rpc("tools/call", { name: "relay_send", arguments: { to: "host:identity-drill", text: "another seat has it", re: 35695, cancel: true } });
  ok("a cancel is a kind of its own, and an older runner still finds the word at its start",
    sends.some(m => m.kind === "cancel" && m.re === 35695 && m.text === "cancel: another seat has it"), JSON.stringify(sends.slice(-1)));
  const loose = sends.length;
  await rpc("tools/call", { name: "relay_send", arguments: { to: "host:identity-drill", text: "never mind", cancel: true } });
  ok("a cancel without the contract it means is not sent", sends.length === loose);
  const seatSend = sends.find(message => message.text === "identity proof");
  ok("the hosted seat's MCP sends as qwen:identity-drill", seatSend?.from === "qwen:identity-drill", JSON.stringify(seatSend));
  ok("the same MCP registers under the qwen seat id",
    registrations.some(message => message.session === "qwen:identity-drill"), JSON.stringify(registrations));
  mcp.kill("SIGKILL");
  mcp = undefined;

  const turnLog = join(work, "turns.log");
  writeFileSync(opencode, `#!/bin/sh\nprintf '%s|%s|%s\\n' "$RELAY_SESSION" "$RELAY_AGENT" "$*" >> "$IDENTITY_TURN_LOG"\necho done\nexit 0\n`);
  chmodSync(opencode, 0o755);
  pollQueue = [{
    id: 1,
    from: "host:identity-drill",
    to: "qwen:identity-drill",
    project: "identity-drill",
    kind: "contract",
    text: "contract: reply to the qwen seat #5738",
  }];
  runner = spawn(process.execPath, [join(ROOT, "bin", "crew-runner.mjs"), "qwen", repo], {
    cwd: ROOT,
    env: {
      ...drillEnv(),
      HOME: home,
      AGENT_BUS_DIR: bus,
      PATH: `${fakebin}:/usr/bin:/bin`,
      RELAY_URL: relayUrl,
      RELAY_PROJECT: "identity-drill",
      RELAY_AGENT: "qwen",
      TRANTOR_NO_WORKTREE: "1",
      CREW_KICKOFF: "identity kickoff",
      IDENTITY_TURN_LOG: turnLog,
    },
    stdio: "ignore",
  });
  const delivered = await eventually(() => {
    if (!existsSync(turnLog)) return "";
    const turns = readFileSync(turnLog, "utf8");
    return turns.includes("contract: reply to the qwen seat #5738") ? turns : "";
  }, "the runner to deliver the reply");
  ok("a reply addressed to qwen:identity-drill is delivered by the qwen runner",
    delivered.includes("contract: reply to the qwen seat #5738"));
  ok("the delivered turn inherits one exact session and agent identity",
    delivered.includes("qwen:identity-drill|qwen|"), delivered.slice(0, 160));
} catch (error) {
  fail++;
  console.log(`  FAIL  harness error — ${error?.stack || error}`);
} finally {
  try { mcp?.kill("SIGKILL"); } catch {}
  try { runner?.kill("SIGKILL"); } catch {}
  await new Promise(resolve => hub.close(resolve));
  endProcessesNaming(work);   // the runner's turn watchdog outlives a killed runner
  rmSync(work, { recursive: true, force: true });
}

console.log(`\nhosted identity drills: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
