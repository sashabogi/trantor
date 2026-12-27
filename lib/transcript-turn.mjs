// Where a Claude Code transcript stands: is its last turn over, and what is one helper doing (#17989).
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { asString } from "./decode.mjs";

const FINAL_STOPS = ["end_turn", "stop_sequence"];
const INTERRUPTED = "[Request interrupted by user";

const blocksOf = row => (Array.isArray(row?.message?.content) ? row.message.content : []);

export function rowText(row) {
  const whole = asString(row?.message?.content);
  if (whole !== null) return whole;
  return blocksOf(row).map(block => asString(block?.text) ?? "").filter(Boolean).join("\n");
}

function resultText(block) {
  const whole = asString(block?.content);
  if (whole !== null) return whole;
  return Array.isArray(block?.content) ? block.content.map(part => asString(part?.text) ?? "").join("\n") : "";
}

export function parseRows(path) {
  const rows = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    try { rows.push(JSON.parse(line)); } catch { rows.push({ type: "torn" }); }
  }
  return rows;
}

function tail(path, want) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, want));
    const bytes = readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    const lines = buffer.subarray(0, bytes).toString("utf8").split("\n");
    const torn = lines.at(-1).trim() !== "";
    if (size > buffer.length) lines.shift();
    return { lines, torn, whole: size <= buffer.length };
  } finally { closeSync(fd); }
}

// Long enough for the Stop hooks to answer after the last words.
const QUIET_MS = 60_000;
const quietSince = (row, now) => { const ts = Date.parse(row?.timestamp || ""); return ts > 0 && now - ts >= QUIET_MS; };
const letGo = row => row.preventedContinuation === false && Array.isArray(row.hookErrors) && row.hookErrors.length === 0;

/** "ended", "working", or null when the rows leave it to herdr. */
// While helpers work Claude Code writes no turn_duration row and herdr says working. So the Stop hooks'
// consent ends a turn too, and so does a minute of silence after its last words.
export function transcriptTurn(path, now = Date.now()) {
  try {
    const { lines, torn } = tail(path, 64 * 1024);
    // A torn last row could be a new prompt; do not reuse an older boundary in that case.
    if (torn) return "working";
    let stirred = false;   // something newer may be the start of the next turn
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { return "working"; }
      if (row?.isSidechain) continue;
      if (row?.type === "system" && row.subtype === "turn_duration") return "ended";
      // A Stop hook that objects sends the turn on, so its summary is no end.
      if (row?.type === "system" && row.subtype === "stop_hook_summary") {
        if (letGo(row) && !stirred) return "ended";
        stirred = true;
        continue;
      }
      if (row?.type === "queue-operation" || (row?.type === "user" && row.isMeta)) stirred = true;
      if (row?.type !== "user" && row?.type !== "assistant") continue;
      const content = asString(row.message?.content) ?? asString(blocksOf(row)[0]?.text);
      if (row.type === "user" && (row.isMeta || (content !== null && /<command-name>|<local-command-stdout>/.test(content)))) continue;
      // Claude Code leaves some finished or interrupted turns without a boundary row. Herdr decides those.
      const over = row.type === "assistant" ? FINAL_STOPS.includes(row.message?.stop_reason) : content?.startsWith(INTERRUPTED);
      if (over) return !stirred && quietSince(row, now) ? "ended" : null;
      return "working";
    }
  } catch { return null; }
  return null;
}

const isTurnRow = row => row?.type === "user" || row?.type === "assistant" || row?.type === "torn";

function endOf(row) {
  if (row?.type === "user" && rowText(row).startsWith(INTERRUPTED)) return "interrupted";
  if (row?.type !== "assistant" || !FINAL_STOPS.includes(row.message?.stop_reason)) return "";
  if (blocksOf(row).some(block => block?.type === "tool_use")) return "";
  if (!rowText(row).trim()) return "";
  return row.isApiErrorMessage ? "api error" : "final";
}

const tag = (text, name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim() ?? "";

function notices(row) {
  const text = row?.type === "user" ? rowText(row) : asString(row?.attachment?.prompt) ?? "";
  if (!text.includes("<task-notification>")) return [];
  return text.split("<task-notification>").slice(1).map(part => ({ id: tag(part, "task-id"), toolUseId: tag(part, "tool-use-id"),
    status: tag(part, "status"), text: tag(part, "result") || tag(part, "summary") })).filter(notice => notice.status);
}

const MONITOR_MS = 300_000, MONITOR_SLACK_MS = 60_000;
const inBackground = block => block.name === "Workflow" || block.name === "Monitor" || (block.input?.run_in_background === true && !/^(Agent|Task)$/.test(block.name));

function startOf(block, ts) {
  const input = block.input || {};
  const limit = block.name === "Monitor" && !input.persistent ? ts + (Number(input.timeout_ms) || MONITOR_MS) + MONITOR_SLACK_MS : Infinity;
  return { toolUseId: block.id, taskId: "", kind: block.name, what: String(input.description || input.name || input.command || block.name), ts, limit };
}

/** Background work these rows started and never heard the end of: workflows, shell commands, monitors. */
export function backgroundWork(rows, now = Date.now()) {
  const open = new Map(), done = [];
  const close = (id, notice) => {
    for (const [key, work] of open) if (id && (key === id || work.taskId === id)) { open.delete(key); if (notice) done.push({ ...work, ...notice }); }
  };
  for (const row of rows) {
    const ts = Date.parse(row?.timestamp || "") || 0;
    for (const block of blocksOf(row)) {
      if (block?.type === "tool_use" && inBackground(block)) open.set(block.id, startOf(block, ts));
      if (block?.type === "tool_use" && /^(TaskStop|KillShell)$/.test(block.name)) close(block.input?.task_id || block.input?.shell_id);
      const work = block?.type === "tool_result" && open.get(block.tool_use_id);
      if (!work) continue;
      const text = resultText(block);
      const id = /background with ID: ([\w-]+)|\(task ([\w-]+)|Task ID: ([\w-]+)/i.exec(text);
      if (id) work.taskId = id[1] || id[2] || id[3];
      // A refused start, or a workflow that answered in place, leaves nothing running.
      else if (block.is_error || (work.kind === "Workflow" && text && !/launched|started|background/i.test(text))) open.delete(block.tool_use_id);
    }
    for (const { id, toolUseId, status, text } of notices(row)) { close(toolUseId, { status, text, endedAt: ts }); close(id, { status, text, endedAt: ts }); }
  }
  return { open: [...open.values()].filter(work => now < work.limit), done };
}

function finalText(rows, last) {
  const id = last.message?.id;
  const parts = id ? rows.filter(row => row.type === "assistant" && row.message?.id === id) : [last];
  return parts.map(rowText).filter(Boolean).join("\n").trim();
}

/** { state: working | waiting | completed | stopped, reason, finalId, text, lastMs } from the helper's own rows. */
export function helperState(rows, now = Date.now()) {
  const last = rows.findLast(isTurnRow);
  const lastMs = Date.parse(last?.timestamp || "") || 0;
  const end = endOf(last);
  if (!end) return { state: "working", reason: "", finalId: "", text: "", lastMs };
  const done = { finalId: last.uuid || last.message?.id || String(lastMs), text: end === "interrupted" ? "" : finalText(rows, last), lastMs };
  if (end === "interrupted") return { state: "waiting", reason: end, ...done };
  if (end === "api error") return { state: "stopped", reason: end, ...done };
  const { open } = backgroundWork(rows, now);
  // A shell command is a process that can be looked for. A workflow or a monitor is not.
  return open.length ? { state: "waiting", reason: "background", onlyCommands: open.every(work => /^(Bash|PowerShell)$/.test(work.kind)), ...done } : { state: "completed", reason: "", ...done };
}

const LEADS = ["main", "team-lead", "*"];

/** What a helper told the session that started it by message, oldest first. */
export function messagesToLead(rows) {
  return rows.flatMap(row => blocksOf(row)
    .filter(block => block?.type === "tool_use" && block.name === "SendMessage" && LEADS.includes(block.input?.to) && asString(block.input.message))
    .map(block => ({ id: block.id, ts: Date.parse(row.timestamp || "") || 0, text: block.input.message })));
}

/** What the parent session was told about its helpers: launch answers, and one notice per finished run. */
export function parentFacts(rows) {
  const results = new Map(), told = new Map();
  for (const row of rows) {
    const ts = Date.parse(row?.timestamp || "") || 0;
    for (const block of blocksOf(row)) {
      if (block?.type !== "tool_result" || !block.tool_use_id) continue;
      // A launch from inside a script is logged without its answer.
      const launchOnly = block.tool_use_id.startsWith("repl_") || /^\s*(Async agent launched|Spawned successfully)/.test(resultText(block));
      results.set(block.tool_use_id, { launchOnly, ts });
    }
    for (const notice of notices(row)) told.set(notice.id, { status: notice.status, ts });
  }
  return { results, told };
}

/** The helper's own transcript decides; the parent only settles a run that broke off without a last word. */
export function settleHelper(own, { agentId, toolUseId }, { results, told }) {
  if (own.state !== "working") return own;
  const notice = told.get(agentId);
  if (notice && own.lastMs && notice.ts >= own.lastMs) return { ...own, state: notice.status === "completed" ? "completed" : "stopped" };
  const result = results.get(toolUseId);
  if (result && !result.launchOnly && !(result.ts && (own.lastMs > result.ts || !own.lastMs))) return { ...own, state: "completed" };
  return own;
}
