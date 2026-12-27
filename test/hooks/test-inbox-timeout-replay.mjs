#!/usr/bin/env node
// Regression tests for #14982: timed-out relay_inbox/hook reads must never reset the cursor or
// replay already-delivered messages, and PostToolUse inbox injections must stay capped.
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { ledgerPaths, parseCursor, readCursorStrict, writeCursor, renderedBefore } from "../../hooks/lib/inbox-ledger.mjs";
import { INBOX_HOOK_LIMIT } from "../../hooks/lib/inbox-page.mjs";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const pexec = promisify(execFile);
const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const HOOK = join(ROOT, "hooks", "inbox-deliver.mjs");

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !detail ? "" : ` — ${detail}`}`);
  if (cond) pass++; else fail++;
};

console.log("# inbox timeout & 437-replay regression tests (#14982)");

const ctxOf = (o) => o?.hookSpecificOutput?.additionalContext || "";

async function runHook({ home, url, session, project, sessionId = "", extraEnv = {} }) {
  const child = pexec(process.execPath, [HOOK], {
    env: {
      ...drillEnv(),
      HOME: home,
      AGENT_BUS_DIR: join(home, ".agent-bus"),
      RELAY_URL: url,
      RELAY_SESSION: session,
      RELAY_PROJECT: project,
      RELAY_INBOX_POLL_MS: "0",
      RELAY_INBOX_TIMEOUT_MS: "250",
      RELAY_INBOX_FIRST_TIMEOUT_MS: "250",
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 15000,
  });
  child.child.stdin.end(JSON.stringify({ session_id: sessionId, cwd: ROOT, tool_name: "Bash", tool_input: { command: "ls" } }));
  const { stdout } = await child;
  try { return JSON.parse((stdout || "{}").trim() || "{}"); } catch { return { __raw: stdout }; }
}

function spawnMcp({ home, url, session, project, extraEnv = {} }) {
  const proc = spawn(process.execPath, [join(ROOT, "mcp.mjs")], {
    cwd: home,
    env: {
      ...drillEnv(),
      HOME: home,
      AGENT_BUS_DIR: join(home, ".agent-bus"),
      RELAY_URL: url,
      RELAY_SESSION: session,
      RELAY_PROJECT: project,
      RELAY_HEARTBEAT_MS: "600000",
      RELAY_INBOX_TIMEOUT_MS: "250",
      RELAY_INBOX_FIRST_TIMEOUT_MS: "250",
      ...extraEnv,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = "";
  const pending = new Map();
  let rpcId = 0;
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try {
        const msg = JSON.parse(line);
        if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      } catch {}
    }
  });
  const rpc = (method, params, timeoutMs = 15000) => {
    const id = ++rpcId;
    const p = new Promise((res, rej) => {
      pending.set(id, res);
      setTimeout(() => { if (pending.has(id)) { pending.delete(id); rej(new Error(`rpc ${method} timed out`)); } }, timeoutMs);
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return p;
  };
  return { proc, rpc };
}

async function bootMcp(opts) {
  const s = spawnMcp(opts);
  await s.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "drill", version: "0" } });
  s.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return s;
}

// --- Controllable mock hub matching real /inbox semantics (deliveredUpTo + stall-on-demand) ---
function createMockHub() {
  let seq = 0;
  const messages = [];
  const delivered = new Map();
  const requests = [];
  let stallNextInbox = 0;
  let consumeDelay = 0;
  const pendingStalls = new Set();

  const deliverable = (m, s) => (m.to === s || m.to === "all") && m.from !== s;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const u = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && ["/inbox", "/poll"].includes(u.pathname)) {
        const session = u.searchParams.get("session") || "";
        const since = Number(u.searchParams.get("since") || 0);
        const peek = u.searchParams.get("peek") === "1";
        requests.push({ session, since, peek });
        if (stallNextInbox > 0) {
          stallNextInbox--;
          const timer = setTimeout(() => {
            pendingStalls.delete(timer);
            if (!res.writableEnded && !res.destroyed) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ messages: [], cursor: since }));
            }
          }, 5000);
          timer.unref?.();
          pendingStalls.add(timer);
          req.on("close", () => { clearTimeout(timer); pendingStalls.delete(timer); });
          return;
        }
        const msgs = messages.filter(m => m.id > since && deliverable(m, session));
        const cursor = msgs.length ? msgs[msgs.length - 1].id : since;
        const prevDelivered = delivered.get(session) || 0;
        if (!peek && cursor > prevDelivered) delivered.set(session, cursor);
        const payload = { messages: msgs, cursor };
        if (prevDelivered > 0) payload.deliveredUpTo = prevDelivered;
        const respond = () => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(payload));
        };
        if (!peek && consumeDelay) {
          setTimeout(respond, consumeDelay);
          consumeDelay = 0;
        } else respond();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  return {
    server,
    requests,
    async start() {
      await new Promise(r => server.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    post(from, to, text, ts = Date.now()) {
      const msg = { id: ++seq, ts, from, to, text: String(text) };
      messages.push(msg);
      return msg;
    },
    setDelivered(session, id) { delivered.set(session, id); },
    getDelivered(session) { return delivered.get(session) || 0; },
    delayConsume(ms) { consumeDelay = ms; },
    stallInbox(count = 1) { stallNextInbox = count; },
    close() {
      for (const t of pendingStalls) clearTimeout(t);
      pendingStalls.clear();
      server.closeAllConnections?.();
      server.close();
    },
  };
}

const work = mkdtempSync(join(tmpdir(), "trantor-14982-"));
const mock = createMockHub();
let hubUrl = "";
const procs = [];

try {
  hubUrl = await mock.start();

  // ---- 1. Unit checks: atomic & monotonic inbox-ledger ----
  console.log("\n1. Ledger cursor parsing, monotonicity & atomic writes:");
  {
    const home = join(work, "unit");
    const paths = ledgerPaths("unit:proj", "sess1234", join(home, ".agent-bus"));
    ok("parseCursor accepts zero and positive integers", parseCursor("0") === 0 && parseCursor("39402\n") === 39402);
    ok("parseCursor rejects empty, NaN, negative and garbage",
      parseCursor("") === null && parseCursor("NaN") === null && parseCursor("-1") === null && parseCursor("12x") === null);

    ok("writeCursor persists initial value", writeCursor(paths, 39402) && readCursorStrict(paths).value === 39402);
    ok("writeCursor refuses to rewind cursor without force", !writeCursor(paths, 100) && readCursorStrict(paths).value === 39402);
    ok("writeCursor refuses NaN and negative values", !writeCursor(paths, NaN) && !writeCursor(paths, -5) && readCursorStrict(paths).value === 39402);
    ok("writeCursor advances monotonically", writeCursor(paths, 39450) && readCursorStrict(paths).value === 39450);
    ok("writeCursor leaves no leftover .tmp files", readdirSync(paths.dir).every(f => !f.endsWith(".tmp")));
    ok("writeCursor allows explicit rewind with force:true", writeCursor(paths, 200, { force: true }) && readCursorStrict(paths).value === 200);
  }

  // ---- 2. The 437-message incident: relay_inbox times out, then PostToolUse hook runs ----
  console.log("\n2. Incident reproduction: 437 delivered messages -> relay_inbox timeout -> PostToolUse hook:");
  {
    const home = join(work, "incident-437");
    mkdirSync(join(home, ".agent-bus"), { recursive: true });
    const SESSION = "orch-host:trantor";
    const PROJECT = "trantor";
    const SID = "orch-sid-437";

    // Start session & MCP BEFORE the 437 messages arrive (simulating a session that ran since 12-06).
    const instPaths = ledgerPaths(SESSION, SID, join(home, ".agent-bus"));
    const sessPaths = ledgerPaths(SESSION, "", join(home, ".agent-bus"));
    writeFileSync(instPaths.startFile, String(Date.now() - 60_000));

    const mcp = await bootMcp({ home, url: hubUrl, session: SESSION, project: PROJECT });
    procs.push(mcp.proc);

    // 437 messages arrive during the session (starting with codex-8 #14835 and claude-4 #14856).
    const baseTs = Date.now() + 50;
    mock.post("codex-8:trantor", SESSION, "Contract #14835 done on 12-06", baseTs);
    mock.post("claude-4:trantor", SESSION, "Contract #14856 done on 12-06", baseTs + 1);
    for (let i = 3; i <= 437; i++) {
      mock.post(`seat-${i % 7}:trantor`, SESSION, `Historical message #${i} from 12-06`, baseTs + i);
    }

    // relay_inbox reads all 437 messages (cursor advances to 437, hub deliveredUpTo advances to 437).
    const initial = await mcp.rpc("tools/call", { name: "relay_inbox", arguments: {} });
    ok("initial relay_inbox succeeds and advances cursor to 437",
      !initial?.result?.isError && initial?.result?.structuredContent?.cursor === 437,
      JSON.stringify(initial?.result?.structuredContent));
    ok("saved session cursor file holds 437",
      readCursorStrict(sessPaths).value === 437,
      JSON.stringify(readCursorStrict(sessPaths)));

    const shownIds = initial.result.structuredContent.messages.map(m => m.id).sort((a,b) => a-b);
    ok("MCP exact ledger contains only its bounded page, not all 437 claimed ids",
      [...renderedBefore(sessPaths, 0, Date.now()+1)].sort((a,b) => a-b).join(",") === shownIds.join(","));

    // Force ONE relay_inbox timeout on /inbox?since=437.
    mock.stallInbox(1);
    const timedOut = await mcp.rpc("tools/call", { name: "relay_inbox", arguments: {} });
    const timeoutText = timedOut?.result?.content?.[0]?.text || timedOut?.error?.message || "";
    ok("relay_inbox returns a timeout error when hub stalls",
      (timedOut?.result?.isError === true || !!timedOut?.error) && /timed out/i.test(timeoutText),
      timeoutText.slice(0, 140));
    ok("timed-out relay_inbox never moves or resets the saved cursor",
      readCursorStrict(sessPaths).value === 437,
      JSON.stringify(readCursorStrict(sessPaths)));

    ok("timed-out MCP read adds no rendered ids",
      [...renderedBefore(sessPaths, 0, Date.now()+1)].sort((a,b) => a-b).join(",") === shownIds.join(","));

    // Immediately run PostToolUse hook (even with NO prior per-instance cursor file, matching an
    // old session whose startFile is from 12-06!). Must inject NOTHING old.
    const afterTimeout = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    ok("PostToolUse hook right after relay_inbox timeout replays ZERO of the 437 old messages",
      Object.keys(afterTimeout).length === 0,
      ctxOf(afterTimeout).slice(0, 200));
    ok("hook cursor catches up to 437 without replaying",
      readCursorStrict(instPaths).value === 437,
      JSON.stringify(readCursorStrict(instPaths)));

    // A normal NEW message still arrives and is shown ONCE.
    const freshMsg = mock.post("codex-9:trantor", SESSION, "fresh ping after timeout recovery", baseTs + 500);
    const delivered = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    const ctx = ctxOf(delivered);
    ok("a normal new message after the timeout is still delivered by the hook",
      ctx.includes("fresh ping after timeout recovery") && ctx.includes("new bus message(s) arrived"),
      ctx.slice(0, 200));
    ok("...and carries NONE of the 437 old messages",
      !ctx.includes("#14835") && !ctx.includes("#14856") && !ctx.includes("Historical message"),
      ctx.slice(0, 200));
    ok("cursor advances past the new message",
      readCursorStrict(instPaths).value === freshMsg.id && readCursorStrict(sessPaths).value === freshMsg.id);

    const repeat = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    ok("the new message is shown ONCE (second hook run is quiet)", Object.keys(repeat).length === 0, ctxOf(repeat).slice(0, 120));

    const mcpAfter = await mcp.rpc("tools/call", { name: "relay_inbox", arguments: {} });
    ok("subsequent relay_inbox does not re-show the message the hook already delivered",
      (mcpAfter?.result?.content?.[0]?.text || "") === "(no new messages)",
      mcpAfter?.result?.content?.[0]?.text);

    const waiting = mock.post("peer:trantor", SESSION, "wait result is really rendered");
    const waitResult = await mcp.rpc("tools/call", { name: "relay_wait", arguments: { timeout: 0 } });
    ok("relay_wait records only messages in its rendered result", !waitResult.result?.isError
      && renderedBefore(sessPaths, 0, Date.now()+1).has(waiting.id));
    mcp.proc.kill();
  }

  // ---- 3. First relay_inbox seed times out (must not fall through to since=0 or rewind later) ----
  console.log("\n3. First relay_inbox seed timeout never falls through to since=0 or rewinds:");
  {
    const home = join(work, "seed-timeout");
    mkdirSync(join(home, ".agent-bus"), { recursive: true });
    const SESSION = "seedtest:trantor";
    const PROJECT = "trantor";
    const beforeBoot = Date.now() - 10_000;
    for (let i = 1; i <= 25; i++) mock.post("old:trantor", SESSION, `pre-boot backlog ${i}`, beforeBoot + i);

    const mcp = await bootMcp({ home, url: hubUrl, session: SESSION, project: PROJECT });
    procs.push(mcp.proc);

    const afterBoot = mock.post("peer:trantor", SESSION, "post-boot message", Date.now() + 100);
    mock.stallInbox(1);
    const first = await mcp.rpc("tools/call", { name: "relay_inbox", arguments: {} });
    ok("timed-out initial seed returns error instead of dumping pre-boot backlog",
      first?.result?.isError === true || !!first?.error);

    const second = await mcp.rpc("tools/call", { name: "relay_inbox", arguments: {} });
    const msgs2 = second?.result?.structuredContent?.messages || [];
    ok("retry after timed-out seed returns ONLY post-boot message",
      msgs2.length === 1 && msgs2[0].id === afterBoot.id,
      JSON.stringify(msgs2.map(m => m.text)));

    const third = await mcp.rpc("tools/call", { name: "relay_inbox", arguments: {} });
    ok("third relay_inbox stays quiet (no rewind back to BOOT_TS)",
      (third?.result?.content?.[0]?.text || "") === "(no new messages)",
      third?.result?.content?.[0]?.text);

    mcp.proc.kill();
  }

  console.log("\nSlow link and saved cursor (#17045):");
  {
    const home = join(work, "slow");
    const session = "slow:trantor";
    const paths = ledgerPaths(session, "", join(home, ".agent-bus"));
    const old = mock.post("peer:trantor", session, "saved", Date.now() - 10000);
    writeCursor(paths, old.id);
    const backlog = mock.post("peer:trantor", session, "before boot", Date.now() - 5000);
    const mcp = await bootMcp({ home, url: hubUrl, session, project: "trantor",
      extraEnv: { RELAY_INBOX_TIMEOUT_MS: "", RELAY_INBOX_FIRST_TIMEOUT_MS: "" } });
    procs.push(mcp.proc);
    const dm = mock.post("orch:other-project", session, "direct", Date.now() + 100);
    mock.stallInbox();
    mock.delayConsume(1800);
    const result = await mcp.rpc("tools/call", { name: "relay_inbox", arguments: {} });
    const reads = mock.requests.filter(r => r.session === session);
    ok("both seed attempts start at the saved cursor",
      reads.length === 3 && reads.slice(0, 2).every(r => r.peek && r.since === old.id));
    ok("one slow consuming read after the boot anchor returns the direct message",
      reads[2]?.since === backlog.id && !reads[2].peek && result.result?.structuredContent?.messages.length === 1
      && result.result.structuredContent.messages[0].id === dm.id && readCursorStrict(paths).value === dm.id);
    const history = await mcp.rpc("tools/call", { name: "relay_inbox", arguments: { before: backlog.id } });
    ok("history still reaches behind the saved cursor without advancing delivery",
      history.result?.structuredContent?.messages[0]?.id === old.id && mock.requests.at(-1).peek
      && mock.getDelivered(session) === dm.id);
    mcp.proc.kill();
  }

  // ---- 4. Hook's own read timeout + corrupt cursor file never replay old messages ----
  console.log("\n4. Hook read timeout and corrupt/stale cursor file never replay old messages:");
  {
    const home = join(work, "hook-timeout");
    mkdirSync(join(home, ".agent-bus"), { recursive: true });
    const SESSION = "hooktest:trantor";
    const PROJECT = "trantor";
    const SID = "hook-sid-1";
    const instPaths = ledgerPaths(SESSION, SID, join(home, ".agent-bus"));
    const oldTs = Date.now() - 5000;
    let lastOld = 0;
    for (let i = 1; i <= 40; i++) lastOld = mock.post("peer:trantor", SESSION, `old hook msg ${i}`, oldTs + i).id;

    // Establish cursor at lastOld.
    writeFileSync(instPaths.startFile, String(Date.now()));
    const init = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    ok("initial hook anchors past 40 old messages", Object.keys(init).length === 0 && readCursorStrict(instPaths).value === lastOld);

    // Force one hook read timeout.
    mock.stallInbox(1);
    const timed = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    ok("timed-out hook emits empty and keeps saved cursor intact",
      Object.keys(timed).length === 0 && readCursorStrict(instPaths).value === lastOld,
      `cursor=${readCursorStrict(instPaths).value} expected=${lastOld}`);

    const after = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    ok("hook run after its own timeout replays nothing old", Object.keys(after).length === 0);

    // Corrupt cursorFile to empty string (simulating a truncated file) while hub deliveredUpTo is at lastOld.
    writeFileSync(instPaths.cursorFile, "");
    const afterCorrupt = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    ok("corrupt/empty cursor file repairs without replaying old messages",
      Object.keys(afterCorrupt).length === 0 && readCursorStrict(instPaths).value === lastOld,
      `cursor=${readCursorStrict(instPaths).value} out=${ctxOf(afterCorrupt).slice(0, 120)}`);

    // Even a stale cursor behind hub deliveredUpTo filters out already-delivered messages.
    const newer = mock.post("peer:trantor", SESSION, "only genuinely new msg");
    writeFileSync(instPaths.cursorFile, String(lastOld - 20));
    writeFileSync(ledgerPaths(SESSION, "", join(home, ".agent-bus")).cursorFile, String(lastOld - 20));
    const filtered = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    const fctx = ctxOf(filtered);
    ok("stale cursor behind deliveredUpTo injects ONLY the newer message",
      fctx.includes("only genuinely new msg") && !fctx.includes("old hook msg"),
      fctx.slice(0, 200));
    ok("cursor advances past the genuinely new message", readCursorStrict(instPaths).value === newer.id);
  }

  // ---- 5. PostToolUse inbox injection cap (20 messages + char cap + "N older not shown") ----
  console.log("\n5. PostToolUse inbox injection caps large bursts with 'N older not shown':");
  {
    const home = join(work, "hook-cap");
    mkdirSync(join(home, ".agent-bus"), { recursive: true });
    const SESSION = "captest:trantor";
    const PROJECT = "trantor";
    const SID = "cap-sid-1";
    const instPaths = ledgerPaths(SESSION, SID, join(home, ".agent-bus"));

    const init = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    ok("cap drill initializes cleanly", Object.keys(init).length === 0);

    // 45 genuinely NEW messages arrive while busy.
    const burstIds = [];
    for (let i = 1; i <= 45; i++) {
      burstIds.push(mock.post("worker:trantor", SESSION, `burst message #${i}`).id);
    }
    const burst = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    const bctx = ctxOf(burst);
    const msgLines = bctx.split("\n").filter(l => l.startsWith("- "));
    const expectedHidden = 45 - INBOX_HOOK_LIMIT;
    const expectedOldestShownId = burstIds[45 - INBOX_HOOK_LIMIT];
    ok(`burst of 45 new messages is capped to ${INBOX_HOOK_LIMIT} rendered lines`,
      msgLines.length === INBOX_HOOK_LIMIT,
      `got ${msgLines.length} lines`);
    const shown = renderedBefore(ledgerPaths(SESSION, "", join(home, ".agent-bus")), 0, Date.now()+1);
    ok("hook exact ledger excludes the hidden part of a capped burst",
      [...shown].join(",") === burstIds.slice(-INBOX_HOOK_LIMIT).join(","));
    ok(`includes '${expectedHidden} older not shown' with before-cursor #${expectedOldestShownId}`,
      bctx.includes(`${expectedHidden} older not shown`) && bctx.includes(`relay_inbox({before:${expectedOldestShownId}})`),
      bctx.split("\n").slice(0, 6).join(" | "));
    ok("shows newest messages and omits oldest hidden ones",
      bctx.includes("burst message #45") && bctx.includes(`burst message #${45 - INBOX_HOOK_LIMIT + 1}`) && !bctx.includes("burst message #1\n") && !bctx.includes("burst message #1:") && !msgLines.some(l => l.includes("burst message #1 ")),
      msgLines[0]);
    ok("cursor advances past the entire burst so next tool call is quiet",
      readCursorStrict(instPaths).value === burstIds[burstIds.length - 1]
      && Object.keys(await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID })).length === 0);

    // Oversized messages hit the char cap even under 20 messages.
    for (let i = 1; i <= 10; i++) {
      mock.post("worker:trantor", SESSION, `huge-${i} ` + "x".repeat(4000));
    }
    const huge = await runHook({ home, url: hubUrl, session: SESSION, project: PROJECT, sessionId: SID });
    const hctx = ctxOf(huge);
    const hugeLines = hctx.split("\n").filter(l => l.startsWith("- "));
    ok("oversized burst honours char cap with 'older not shown'",
      hugeLines.length >= 1 && hugeLines.length < 10 && /\d+ older not shown/.test(hctx) && hctx.length < 16000,
      `lines=${hugeLines.length} len=${hctx.length}`);
  }

  // ---- 6. Real hub /inbox returns prior deliveredUpTo watermark ----
  console.log("\n6. Real hub /inbox returns prior deliveredUpTo watermark:");
  {
    const realDir = join(work, "real-hub");
    mkdirSync(realDir, { recursive: true });
    const realHub = await startTestHub({ dir: realDir, env: { RELAY_AUTH: "off", RELAY_STATE: join(realDir, "bus.json") } });
    try {
      const post = (p, b) => fetch(realHub.base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) }).then(r => r.json());
      const get = (p) => fetch(realHub.base + p).then(r => r.json());
      const S = "real:trantor";
      await post("/register", { session: S, project: "trantor" });
      await post("/register", { session: "peer:trantor", project: "trantor" });
      const m1 = await post("/send", { from: "peer:trantor", to: S, text: "already seen" });
      await get(`/inbox?session=${encodeURIComponent(S)}&since=0`); // claims m1
      const m2 = await post("/send", { from: "peer:trantor", to: S, text: "brand new" });
      // Stale cursor (since=0) read: hub returns deliveredUpTo = m1.id (prior watermark BEFORE advancing to m2).
      const stale = await get(`/inbox?session=${encodeURIComponent(S)}&since=0&peek=1`);
      ok("real hub /inbox reports prior deliveredUpTo watermark",
        stale.deliveredUpTo === m1.id && stale.messages.some(m => m.id === m2.id),
        JSON.stringify({ deliveredUpTo: stale.deliveredUpTo, m1: m1.id, m2: m2.id }));

      // Run real inbox-deliver.mjs with a stale cursor=0 against the REAL hub: must inject ONLY m2!
      const home = join(work, "real-hook-home");
      const instPaths = ledgerPaths(S, "real-sid", join(home, ".agent-bus"));
      mkdirSync(instPaths.dir, { recursive: true });
      writeFileSync(instPaths.cursorFile, "0");
      const out = await runHook({ home, url: realHub.base, session: S, project: "trantor", sessionId: "real-sid" });
      const ctx = ctxOf(out);
      ok("hook against real hub with stale cursor=0 injects ONLY the undelivered message",
        ctx.includes("brand new") && !ctx.includes("already seen"),
        ctx.slice(0, 200));
    } finally {
      await realHub.stop();
    }
  }
} finally {
  for (const p of procs) { try { p.kill(); } catch {} }
  mock.close();
  try { rmSync(work, { recursive: true, force: true }); } catch {}
}

console.log(`\ntest-inbox-timeout-replay: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
