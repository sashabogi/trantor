#!/usr/bin/env node
// Typed outputs for the busiest relay tools (#15465): relay_inbox, relay_board (card + mine),
// relay_peers, relay_task_move and relay_send advertise an outputSchema and return a
// structuredContent that validates against it, while their readable text stays byte-for-byte
// unchanged. Drives the REAL mcp.mjs stdio transport against a throwaway hub.
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { z } from "zod";
import { formatInboxPage } from "../../hooks/lib/inbox-page.mjs";
import { drillEnv } from "../drill-env.mjs";
import { freezeClock } from "../lib/freeze-clock.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const FROZEN_TS = 1700000000000;
const CLOCK_PRELOAD = `--import=${pathToFileURL(join(ROOT, "test/lib/freeze-clock.mjs")).href}`;
let pass = 0, fail = 0;
const ok = (n, c, x = "") => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ ${n}${x ? " — " + x : ""}`); } };

console.log("# trantor relay typed-outputs drill (#15465)");

const W = mkdtempSync(join(tmpdir(), "trantor-typed-"));
mkdirSync(join(W, ".agent-bus"), { recursive: true });
const PROJ = "typeddriv", SESSION = `typed:${PROJ}`, PEER = `peer:${PROJ}`;
const hub = await startTestHub({ dir: W });
const HUB = hub.base;

// the REAL MCP server as a stdio JSON-RPC peer, spawned per session id.
function spawnMcp(session) {
  const m = spawn("node", [join(ROOT, "mcp.mjs")], {
    cwd: W,
    env: { ...drillEnv(), HOME: W, AGENT_BUS_DIR: join(W, ".agent-bus"), RELAY_URL: HUB,
      RELAY_SESSION: session, RELAY_PROJECT: PROJ, RELAY_HEARTBEAT_MS: "600000", TRANTOR_SEAT: PROJ,
      TRANTOR_TEST_FROZEN_TS: String(FROZEN_TS),
      NODE_OPTIONS: [process.env.NODE_OPTIONS, CLOCK_PRELOAD].filter(Boolean).join(" ") },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  let rpcId = 0;
  m.stdout.on("data", d => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const msg = JSON.parse(line); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } } catch {}
    }
  });
  const rpc = (method, params, timeoutMs = 30000) => {
    const id = ++rpcId;
    const p = new Promise((res, rej) => {
      pending.set(id, res);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error(`rpc ${method} timed out`)); } }, timeoutMs);
    });
    m.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  };
  return { proc: m, rpc };
}

async function boot(session) {
  const s = spawnMcp(session);
  await s.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "drill", version: "0" } });
  s.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return s;
}

const mcp = await boot(SESSION);
const peer = await boot(PEER);

const list = await mcp.rpc("tools/list", {});
const tools = new Map((list?.result?.tools || []).map(t => [t.name, t]));
const textOf = (r) => r?.result?.content?.[0]?.text ?? "";
const call = (s, name, args) => s.rpc("tools/call", { name, arguments: args });

// Validate a tool's structuredContent against the outputSchema it advertises; returns the raw
// structuredContent for further field-level assertions.
function validate(name, r) {
  const t = tools.get(name);
  const schema = t?.outputSchema ? z.fromJSONSchema(t.outputSchema) : null;
  const sc = r?.result?.structuredContent;
  ok(`${name} advertises an outputSchema`, !!t?.outputSchema);
  ok(`${name} returns structuredContent`, !!sc);
  if (sc && schema) {
    const p = schema.safeParse(sc);
    ok(`${name} structuredContent validates against its outputSchema`,
      p.success, p.success ? "" : JSON.stringify(p.error?.issues?.slice(0, 2) || p.error));
  }
  return sc;
}

// ---- relay_peers --------------------------------------------------------------------------
{
  const r = await call(mcp, "relay_peers", {});
  const text = textOf(r);
  const sc = validate("relay_peers", r);
  ok("relay_peers text names this session as (you)", text.includes(`${SESSION} (you)`), text.slice(0, 120));
  ok("relay_peers text lists the peer session", text.includes(PEER), text.slice(0, 120));
  ok("relay_peers typed peers carry both sessions",
    (sc?.peers || []).some(p => p.session === SESSION) && (sc?.peers || []).some(p => p.session === PEER));
}

// ---- relay_send ---------------------------------------------------------------------------
{
  const r = await call(mcp, "relay_send", { to: PEER, text: "hello from typed" });
  const text = textOf(r);
  const sc = validate("relay_send", r);
  ok("relay_send text is the sent line", text === `sent #${sc?.id} to ${PEER}`, text.slice(0, 120));
  ok("relay_send typed carries id, to and empty delivery", Number.isInteger(sc?.id) && sc.to === PEER && sc.delivery === "");
  await call(mcp, "relay_send", { to: PEER, text: "second typed message" });
}

// ---- relay_inbox --------------------------------------------------------------------------
{
  const r = await call(peer, "relay_inbox", {});
  const text = textOf(r);
  const sc = validate("relay_inbox", r);
  const ascending = [...(sc?.messages || [])].reverse();
  const restoreClock = freezeClock(FROZEN_TS);
  let expected;
  try { expected = formatInboxPage(ascending).text; } finally { restoreClock(); }
  ok("relay_inbox text is formatInboxPage(messages) byte-for-byte", text === expected, text.slice(0, 120));
  const m = (sc?.messages || []).find(x => x.text === "hello from typed");
  ok("relay_inbox typed messages carry the sent message", !!m && m.from === SESSION && m.to === PEER);
  ok("relay_inbox typed messages are newest first", sc?.messages?.[0]?.text === "second typed message" && sc?.messages?.[1]?.text === "hello from typed");
  const empty = await call(peer, "relay_inbox", {});
  const emptySc = validate("relay_inbox", empty);
  ok("relay_inbox empty read says (no new messages)", textOf(empty) === "(no new messages)");
  ok("relay_inbox empty read has no typed messages", (emptySc?.messages || []).length === 0);
}

// ---- relay_task_move + relay_board (mine + card) -------------------------------------------
{
  const add = await call(mcp, "relay_task_add", { title: "mine typed card", note: "plan: typed card" });
  const id = Number(textOf(add).match(/card #(\d+)/)?.[1] || 0);
  ok("relay_task_add seeded a card", Number.isInteger(id) && id > 0);

  const moved = await call(mcp, "relay_task_move", { id, status: "doing" });
  ok("relay_task_move text is the move line", textOf(moved) === `card #${id} -> doing`, textOf(moved));
  const moveSc = validate("relay_task_move", moved);
  ok("relay_task_move typed carries id, status and moved", moveSc?.id === id && moveSc?.status === "doing" && moveSc?.moved === true);

  const mine = await call(mcp, "relay_board", { mine: true });
  ok("relay_board mine text has the one card line", textOf(mine) === `#${id} [doing] unrated · mine typed card`, textOf(mine));
  const mineSc = validate("relay_board", mine);
  ok("relay_board mine typed carries the card", mineSc?.mode === "mine" && (mineSc?.cards || []).some(c => c.id === id && c.status === "doing"));

  const card = await call(mcp, "relay_board", { card: id });
  const expected = `#${id} mine typed card\nstatus: doing · @${SESSION}\ndrill: (none on the card — the hub refuses a move to done until a drill line exists: relay_task_move with \`drill\`, a checklist item or a note starting "Drill:")\nnotes (1):\n  ${SESSION}: plan: typed card`;
  ok("relay_board card text is the full card view", textOf(card) === expected, textOf(card).slice(0, 160));
  const cardSc = validate("relay_board", card);
  ok("relay_board card typed carries the full card",
    cardSc?.mode === "card" && cardSc?.card?.id === id && cardSc?.card?.status === "doing"
    && Array.isArray(cardSc?.card?.dependsOn) && Array.isArray(cardSc?.card?.checklist)
    && (cardSc?.card?.notes || []).some(n => n.by === SESSION && n.text === "plan: typed card"));
}

mcp.proc.kill(); peer.proc.kill(); hub.proc.kill();
rmSync(W, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
