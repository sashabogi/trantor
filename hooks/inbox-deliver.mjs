#!/usr/bin/env node
// trantor PostToolUse inbox delivery — delivery is pull-on-demand and a busy session never polls, so
// this hook polls /inbox on each tool call and injects NEW peer messages as additionalContext.
// Cheap + fail-silent by contract: poll stamp, short timeout, always valid stdout. The cursor anchors
// to SESSION START (hooks/lib/inbox-ledger.mjs), never to the first successful poll.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { resolveProject, hostId, busDir } from "../lib/project.mjs";
import { signedGet } from "./lib/api.mjs";   // signed: enforce hubs 401 unsigned reads — unsigned, T1 delivery is silently dead
import { ledgerPaths, ensureStart, anchorCursor, readCursor, readCursorStrict, writeCursor, recordRendered } from "./lib/inbox-ledger.mjs";
import { hostHere } from "../lib/helper-host.mjs";
import { formatHookMessages, INBOX_HOOK_LIMIT, INBOX_HOOK_CHARS } from "./lib/inbox-page.mjs";

const POLL_MS = Number(process.env.RELAY_INBOX_POLL_MS || 4000);
const FETCH_TIMEOUT_MS = Number(process.env.RELAY_INBOX_TIMEOUT_MS || 1500);
// The first poll of a session also enrolls its instance key on the hub (up to 4s on a remote hub);
// 1.5s guaranteed it timed out and the seed slid to a later, random tool call. Paid once per session.
const FIRST_RUN_TIMEOUT_MS = Number(process.env.RELAY_INBOX_FIRST_TIMEOUT_MS || 4000);
const MAX_INJECT = Math.max(1, Number(process.env.RELAY_INBOX_HOOK_LIMIT || INBOX_HOOK_LIMIT) || INBOX_HOOK_LIMIT);
const MAX_INJECT_CHARS = Math.max(200, Number(process.env.RELAY_INBOX_HOOK_CHARS || INBOX_HOOK_CHARS) || INBOX_HOOK_CHARS);

// Keep injected text safe to embed in JSON: drop control chars that could corrupt the
// additionalContext payload (the model still gets the readable message).
function sanitize(s) { return String(s == null ? "" : s).replace(/[\x00-\x1f\x7f-\x9f]/g, " "); }

async function getInbox(session, since, instance, project, { peek = false, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const { ok, json } = await signedGet(`/inbox?session=${encodeURIComponent(session)}&since=${since}${peek ? "&peek=1" : ""}`, { timeoutMs, session, instance, project });
  if (!ok || !json) throw new Error("hub unreachable");
  return json;   // { messages: [...], cursor, superseded?, deliveredUpTo?, rewound? }
}

// PostToolUse hands the tool-input JSON on stdin and it MUST be drained (a big Write can exceed the
// pipe buffer) and KEPT: session_id keys the per-instance cursor and cwd names the project.
function drainStdin() {
  return new Promise(res => {
    let d = "";
    let done = false;
    const finish = () => { if (done) return; done = true; clearTimeout(timer); res(d); };
    let timer = setTimeout(finish, 500);
    timer.unref?.();
    try {
      process.stdin.setEncoding("utf8"); process.stdin.resume();
      process.stdin.on("data", c => {
        d += c;
        clearTimeout(timer);
        timer = setTimeout(finish, 500);
        timer.unref?.();
      });
      process.stdin.on("end", finish);
      process.stdin.on("error", finish);
    } catch { finish(); }
  });
}

// Self-validating stdout: model-facing additionalContext only when we actually deliver.
function emit(ctx) {
  if (!ctx) return "{}";
  const obj = { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: ctx } };
  const out = JSON.stringify(obj);
  try { JSON.parse(out); return out; } catch { return "{}"; }
}

async function main(stdinRaw) {
  // session_id keys the per-instance subkey + cursor (so baton twins stay isolated); cwd drives project routing.
  let _in = {};
  let stdinTruncated = false;
  if (stdinRaw && stdinRaw.trim()) {
    try { _in = JSON.parse(stdinRaw); } catch { stdinTruncated = true; }
  }
  if (stdinTruncated) {
    const sid = stdinRaw.match(/"session_id"\s*:\s*"([^"\\]+)"/)?.[1] || "";
    const aid = stdinRaw.match(/"agent_id"\s*:\s*"([^"\\]+)"/)?.[1] || "";
    const cwd = stdinRaw.match(/"cwd"\s*:\s*"([^"\\]+)"/)?.[1] || "";
    if (sid) _in.session_id = sid;
    if (aid) _in.agent_id = aid;
    if (cwd) _in.cwd = cwd;
  }
  const instanceId = String(_in.session_id || "");
  // a sub-agent's tool call must not consume the orchestrator's mail: it would land in the worker's context and be marked read (#15266)
  if (_in.agent_id) return "{}";
  if (hostHere()) return "{}";   // #17989: the mail belongs to the session that took over
  const projectDir = _in.cwd || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  // Mirror heartbeat.mjs / sessionstart.mjs: a home-directory session isn't project work and
  // isn't on the bus — nothing to deliver. Opt in with RELAY_SESSION / RELAY_PROJECT.
  if (!process.env.RELAY_SESSION && !process.env.RELAY_PROJECT && projectDir === homedir()) return "{}";

  // Resolve THIS session's identity EXACTLY as mcp.mjs / heartbeat.mjs do, so we poll the
  // same peer the relay registered (RELAY_SESSION wins; else RELAY_AGENT brand; else host:project).
  const project = resolveProject(projectDir);

  // IDENTITY DRIFT: the relay MCP resolved its project once at session start and cannot see a later
  // `cd`, while hooks resolve per call. Not repairable here, so say it plainly, once, with the ways out.
  const driftNote = (() => {
    try {
      const startDir = process.env.CLAUDE_PROJECT_DIR || "";
      if (!startDir || startDir === projectDir) return "";
      const startProject = resolveProject(startDir);
      if (!startProject || startProject === project) return "";
      const session0 = String(_in.session_id || "s");
      const seat = (p) => (process.env.RELAY_AGENT ? `${process.env.RELAY_AGENT}:${p}` : `${hostId()}:${p}`);
      const marker = join(busDir(), `inbox-drift-${[session0, startProject, project].join("-")}`.replace(/[^A-Za-z0-9_.@-]/g, "_"));
      if (existsSync(marker)) return "";
      try { writeFileSync(marker, String(Date.now())); } catch {}
      return `<trantor-identity-drift receiving="${seat(project)}" sending="${seat(startProject)}">\n`
        + `⚠️ **This session now has two bus identities.** You are working in \`${projectDir}\` but the session `
        + `started in \`${startDir}\`, and the relay MCP server is a separate process that resolved its project `
        + `once at boot and cannot follow a directory change.\n`
        + `- Mail reaches you as **${seat(project)}** (this directory).\n`
        + `- \`relay_send\`, \`relay_task_add\` and the other relay tools speak as **${seat(startProject)}** (where the session began).\n`
        + `So reads can work while sends fail: on a hub running RELAY_AUTH=enforce the sending identity may not be `
        + `enrolled, and relay_send returns 401 while messages keep arriving.\n`
        + `**Two ways out:** start the session from the project directory (\`cd ${projectDir} && claude\`), or set `
        + `\`RELAY_PROJECT=${project}\` for the session so both halves resolve the same way. Until then, say so rather `
        + `than reporting the bus as broken.\n</trantor-identity-drift>\n`;
    } catch { return ""; }
  })();

  // Surface it on its own call. The paths below bail early on a poll throttle, an empty inbox or a
  // down hub, so folding the notice in there would mean it almost never appears.
  if (driftNote) return emit(driftNote);
  const session = process.env.RELAY_SESSION
    || (process.env.RELAY_AGENT ? `${process.env.RELAY_AGENT}:${project}` : `${hostId()}:${project}`);

  const paths = ledgerPaths(session, instanceId);
  const sessionPaths = instanceId ? ledgerPaths(session, "") : paths;
  const { pollStamp } = paths;
  // Session start, as this ledger knows it: stamped before any network call so a failed first poll
  // can't move it. Written on the first run of the session (sessionstart.mjs usually got there first).
  const startTs = ensureStart(paths);

  // Throttle: poll the hub at most once per POLL_MS. Write the stamp BEFORE the network call
  // so a burst of parallel tool calls doesn't all fire (and double-deliver).
  try {
    if (existsSync(pollStamp)) {
      const last = Number(readFileSync(pollStamp, "utf8")) || 0;
      if (Date.now() - last < POLL_MS) return "{}";   // within window — skip
    }
  } catch {}
  try { writeFileSync(pollStamp, String(Date.now())); } catch {}

  const sessionSaved = readCursor(sessionPaths);
  const current = readCursorStrict(paths);
  let cursor = 0;
  if (!current.valid) {
    // First successful run (or repairing an unreadable/corrupt cursor file): PEEK the inbox and
    // anchor to session start, never behind already-delivered ids. On failure write nothing —
    // a timeout must never reset or move the saved cursor.
    try {
      const res = await getInbox(session, 0, instanceId, project, { peek: true, timeoutMs: FIRST_RUN_TIMEOUT_MS });
      const hubDelivered = Number(res.deliveredUpTo) || 0;
      cursor = Math.max(anchorCursor(res.messages, startTs), hubDelivered, sessionSaved);
      writeCursor(paths, cursor, { force: current.exists });
      if (cursor > 0 && !res.superseded && sessionPaths !== paths) writeCursor(sessionPaths, cursor);
    } catch { return "{}"; }
  } else {
    cursor = Math.max(current.value, sessionSaved);
  }

  let rawMessages = [], next = cursor, superseded = false, rewound = false, hubDelivered = 0;
  try {
    const res = await getInbox(session, cursor, instanceId, project);
    rawMessages = Array.isArray(res.messages) ? res.messages : [];
    rewound = res.rewound === true;
    superseded = res.superseded === true;
    hubDelivered = Number(res.deliveredUpTo) || 0;
    const resCursor = Number(res.cursor);
    next = rewound && Number.isSafeInteger(resCursor) && resCursor >= 0
      ? resCursor
      : Math.max(cursor, hubDelivered, Number.isSafeInteger(resCursor) && resCursor >= 0 ? resCursor : 0);
  } catch { return "{}"; }   // hub down / timeout — never block the tool flow

  const floor = rewound ? 0 : Math.max(cursor, hubDelivered);
  const messages = rawMessages.filter(m => Number(m?.id) > floor);
  const maxMsgId = messages.reduce((hi, m) => Math.max(hi, Number(m?.id) || 0), 0);
  const advanceTo = rewound ? next : Math.max(next, maxMsgId);

  if (rewound) {
    writeCursor(paths, advanceTo, { force: true });
    if (!superseded && sessionPaths !== paths) writeCursor(sessionPaths, advanceTo, { force: true });
  } else if (advanceTo > (current.valid ? current.value : -1) || messages.length > 0) {
    writeCursor(paths, advanceTo);
    if (!superseded && sessionPaths !== paths) writeCursor(sessionPaths, advanceTo);
  }

  // Stand-down note (never a block): a newer instance of this durable identity claimed the baton.
  if (superseded && !messages.length) {
    return emit(`<trantor-inbox count="0">\n⚠️ A newer instance of this session has claimed the baton (instance supersession). Stand down: finish your current thought, do not consume bus messages, and let the new session carry the work.\n</trantor-inbox>\n`);
  }

  if (!messages.length) return "{}";

  const { lines, messages: rendered } = formatHookMessages(messages, {
    session,
    limit: MAX_INJECT,
    capChars: MAX_INJECT_CHARS,
    sanitize,
  });

  const ctx =
    `<trantor-inbox count="${messages.length}">\n` +
    (superseded ? `⚠️ A newer instance of this session has claimed the baton — stand down after handling anything addressed directly to you; the new session carries the work.\n` : "") +
    `📬 ${messages.length} new bus message(s) arrived while you were working (you did not poll for these — Trantor surfaced them automatically):\n` +
    lines.join("\n") + `\n` +
    `If a peer is asking you something or waiting on you, reply now with the relay_send tool (to their session id). ` +
    `If a message just needs an ack, send a short one. You can keep working after responding.\n` +
    `</trantor-inbox>\n`;

  recordRendered(sessionPaths, rendered, "hook");
  return emit(ctx);
}

// Never block or break the tool flow: drain stdin, swallow everything, always emit valid stdout.
drainStdin()
  .then(main)
  .then(out => { try { process.stdout.write(out || "{}"); } catch {} })
  .catch(() => { try { process.stdout.write("{}"); } catch {} })
  .finally(() => process.exit(0));
