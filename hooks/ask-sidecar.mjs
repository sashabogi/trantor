#!/usr/bin/env node
// Export a live AskUserQuestion before Claude's transcript flushes it (#6533).
import { createHash } from "node:crypto";
import {
  mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { sessionContext } from "./lib/api.mjs";

function readStdin() {
  return new Promise(res => {
    let d = ""; process.stdin.setEncoding("utf8");
    process.stdin.on("data", c => { d += c; });
    process.stdin.on("end", () => res(d));
    setTimeout(() => res(d), 400);
  });
}

const busDir = () => process.env.AGENT_BUS_DIR || join(homedir(), ".agent-bus");

function sidecarPath(sessionId) {
  const sid = String(sessionId ?? "").trim();
  if (!sid || sid === "." || sid === ".." || !/^[A-Za-z0-9._-]+$/.test(sid)) return null;
  return join(busDir(), "asks", `${sid}.json`);
}

function toolUseId(input) {
  const id = input?.tool_use_id;
  return id === undefined || id === null || String(id).trim() === "" ? null : String(id);
}

function existingOpen(path, sessionId) {
  try {
    const stored = JSON.parse(readFileSync(path, "utf8"));
    return String(stored.session_id ?? "") === String(sessionId) ? stored : null;
  } catch {
    return null;
  }
}

function sameOpen(left, right) {
  return left.session_id === right.session_id && left.project === right.project &&
    left.cwd === right.cwd && (left.tool_use_id ?? null) === right.tool_use_id &&
    left.event === right.event && (left.visible_ts ?? null) === right.visible_ts &&
    JSON.stringify(left.questions) === JSON.stringify(right.questions);
}

// The declaration the Chat chips render from (#7776): the first question, its options as offered,
// and whether several may be picked. Chips never invent an option that is not in this list.
function declaredAsk(questions) {
  const first = questions[0] ?? {};
  const question = String(first.question ?? "");
  if (!question) return null;
  const options = (Array.isArray(first.options) ? first.options : [])
    .map(o => ({ label: String(o?.label ?? ""), description: String(o?.description ?? "") }))
    .filter(o => o.label)
    .map(o => o.description ? o : { label: o.label });
  return { question, options, multi: first.multiSelect === true };
}

function writeAtomic(sessionId, path, payload) {
  const dir = join(busDir(), "asks");
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${String(sessionId)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) {
    try { unlinkSync(tmp); } catch {}
    throw error;
  }
}

function writeOpen(input, path) {
  if (String(input.tool_name ?? "") !== "AskUserQuestion") return;
  const questions = input.tool_input?.questions;
  if (!Array.isArray(questions)) return;
  const cwd = String(input.cwd ?? "");
  const ctx = sessionContext(cwd);
  const stored = existingOpen(path, input.session_id);
  const incomingId = toolUseId(input);
  const now = Date.now();
  const permissionVisible = String(input.hook_event_name ?? "") === "PermissionRequest";
  const visibleTs = stored?.visible_ts ?? (permissionVisible ? now : null);
  const payload = {
    session_id: String(input.session_id),
    project: ctx.project,
    cwd,
    tool_use_id: incomingId ?? stored?.tool_use_id ?? null,
    kind: "AskUserQuestion",
    ask: declaredAsk(questions),
    questions,
    event: visibleTs === null ? "PreToolUse" : "PermissionRequest",
    visible_ts: visibleTs,
    ts: stored?.ts ?? now,
  };
  if (stored && sameOpen(stored, payload)) return;
  writeAtomic(input.session_id, path, payload);
}

// A relay_ask is the turn-ending ask (#7756): the question is out on the bus and the session
// idles at its prompt until the answer lands, so the sidecar stays open past Stop and closes on
// the next prompt. It offers no options: the card shows the question, chips show nothing.
const isRelayAsk = name => /(^|__)relay_ask$/.test(String(name ?? ""));

function writeRelayAsk(input, path) {
  const question = String(input.tool_input?.question ?? "").trim();
  if (!question) return;
  const cwd = String(input.cwd ?? "");
  const now = Date.now();
  writeAtomic(input.session_id, path, {
    session_id: String(input.session_id),
    project: sessionContext(cwd).project,
    cwd,
    tool_use_id: toolUseId(input),
    kind: "relay_ask",
    ask: { question, options: [], multi: false },
    questions: [{ question, header: "ask", multiSelect: false, options: [] }],
    event: "PreToolUse",
    visible_ts: now,
    ts: now,
  });
}

// Blocked prompts (#15141). Captured on Claude Code 2.1.331: PermissionRequest carries no
// tool_use_id and Elicitation carries an id only in url mode, so the sidecar mints one; a terminal
// "No" or Escape interrupts the turn and fires no hook at all, so that close waits for the next
// prompt. The option lists are closed: nothing here is read from the screen.
const PROMPT_KINDS = new Set(["permission", "elicitation"]);
const TEXT_LIMIT = 2000;
const clip = text => String(text ?? "").trim().slice(0, TEXT_LIMIT);
const mintId = (sessionId, now) =>
  `prompt_${createHash("sha256").update(`${sessionId}:${now}`).digest("hex").slice(0, 24)}`;

const textOf = value => (value === String(value) ? value.trim() : "");

function permissionSummary(toolInput) {
  const fields = toolInput ?? {};
  for (const key of ["command", "file_path", "notebook_path", "url", "path", "pattern", "query"]) {
    const value = textOf(fields[key]);
    if (value) return clip(value);
  }
  return Object.keys(fields).length ? clip(JSON.stringify(fields)) : "";
}

function writePrompt(input, path, kind, id, question, labels, detail) {
  const cwd = String(input.cwd ?? "");
  const now = Date.now();
  const stored = existingOpen(path, input.session_id);
  const payload = {
    session_id: String(input.session_id),
    project: sessionContext(cwd).project,
    cwd,
    tool_use_id: id ?? mintId(input.session_id, now),
    kind,
    ask: { question, options: labels.map(label => ({ label })), multi: false },
    questions: [],
    detail,
    event: String(input.hook_event_name),
    visible_ts: now,
    ts: now,
  };
  if (kind === "permission") payload.call = callOf(input);
  // A relay_ask that needs permission first comes back when its own call completes.
  if (stored?.kind === "relay_ask" && isRelayAsk(input.tool_name)) payload.resume = stored;
  writeAtomic(input.session_id, path, payload);
}

function writePermission(input, path) {
  const tool = String(input.tool_name ?? "").trim();
  if (!tool) return;
  writePrompt(input, path, "permission", null, `Allow ${tool}?`, ["Allow once", "Deny"],
    { tool, summary: permissionSummary(input.tool_input) });
}

// A form whose only field is a string enum (#15735) is a pick list: the phone offers each value,
// and the desktop fills the field and submits Accept. Booleans, free text and two or more fields
// stay Decline-only. Values are capped so the option list stays a list.
const ENUM_LIMIT = 12;

function enumField(schema) {
  const entries = Object.entries(schema?.properties ?? {});
  if (entries.length !== 1) return null;
  const [name, field] = entries[0];
  const values = field?.type === "string" && Array.isArray(field.enum) ? field.enum : [];
  const usable = values.length > 0 && values.length <= ENUM_LIMIT &&
    values.every(value => value === String(value) && value.trim() && value.length <= 200) &&
    new Set(values).size === values.length;
  return usable ? { name, values } : null;
}

function writeElicitation(input, path) {
  const server = String(input.mcp_server_name ?? "").trim();
  const message = clip(input.message);
  const mode = input.mode === "url" ? "url" : "form";
  const fields = Object.keys(input.requested_schema?.properties ?? {}).length;
  const detail = { server, message, fields, mode };
  if (mode === "url") detail.url = clip(input.url);
  const pick = mode === "form" ? enumField(input.requested_schema) : null;
  if (pick) Object.assign(detail, { field: pick.name, values: pick.values });
  const labels = mode === "form" && fields === 0 ? ["Accept", "Decline"]
    : pick ? [...pick.values, "Decline"] : ["Decline"];
  const id = String(input.elicitation_id ?? "").trim() || null;
  writePrompt(input, path, "elicitation", id, message || `${server || "An MCP server"} requests your input`,
    labels, detail);
}

const callOf = input => createHash("sha256")
  .update(JSON.stringify([String(input.tool_name ?? ""), input.tool_input ?? null])).digest("hex").slice(0, 24);
const serverOf = name => `mcp__${String(name ?? "").replace(/[^A-Za-z0-9_-]/g, "_")}__`;

// Tools run side by side, and any of them can finish while another one waits for a yes. Only the
// call that was asked about closes the note; without it the phone could show no choices at all.
function closes(input, stored) {
  if (String(input.hook_event_name) === "ElicitationResult") return stored.kind === "elicitation";
  if (stored.kind === "elicitation") return String(input.tool_name ?? "").startsWith(serverOf(stored.detail?.server));
  if (stored.resume && isRelayAsk(input.tool_name)) return true;
  return !stored.call || stored.call === callOf(input);
}

function closePrompt(input, path) {
  let stored = null;
  try { stored = JSON.parse(readFileSync(path, "utf8")); } catch {}
  if (!PROMPT_KINDS.has(stored?.kind) || !closes(input, stored)) return;
  const resume = stored.resume;
  if (resume?.kind === "relay_ask" && isRelayAsk(input.tool_name) &&
      String(input.hook_event_name) === "PostToolUse") {
    writeAtomic(input.session_id, path, resume);
    return;
  }
  try { unlinkSync(path); } catch {}
}

function closeTool(input, path) {
  const stored = JSON.parse(readFileSync(path, "utf8"));
  const storedId = stored.tool_use_id ?? null;
  if (storedId === null || storedId === toolUseId(input)) unlinkSync(path);
}

function closeTurn(path) {
  let stored = null;
  try { stored = JSON.parse(readFileSync(path, "utf8")); } catch {}
  if (stored?.kind === "relay_ask") return;
  try { unlinkSync(path); } catch {}
}

// The blocked-prompt paths print nothing at all: a PermissionRequest or Elicitation reader must
// find no stdout it could take for a decision. The AskUserQuestion paths keep their "{}".
let silent = false;
try {
  const raw = await readStdin();
  const input = JSON.parse(raw || "{}");
  const event = String(input?.hook_event_name ?? "");
  const question = String(input?.tool_name ?? "") === "AskUserQuestion";
  const closing = event === "PostToolUse" || event === "PostToolUseFailure";
  const prompt = event === "Elicitation" || event === "ElicitationResult" ||
    ((event === "PermissionRequest" || closing) && !question);
  silent = prompt;
  const path = sidecarPath(input?.session_id);
  if (path && prompt) {
    if (event === "PermissionRequest") writePermission(input, path);
    else if (event === "Elicitation") writeElicitation(input, path);
    else closePrompt(input, path);
  } else if (path) {
    if (event === "PreToolUse" && isRelayAsk(input.tool_name)) writeRelayAsk(input, path);
    else if (event === "PreToolUse" || event === "PermissionRequest") writeOpen(input, path);
    else if (closing) closeTool(input, path);
    else if (event === "Stop") closeTurn(path);
    else if (event === "UserPromptSubmit") {
      try { unlinkSync(path); } catch {}
    }
  }
} catch {}

// Informational state only: never approve, deny, answer, or inject context.
if (!silent) process.stdout.write("{}");
