// Where a Claude Code transcript stands: is its last turn over, and what is one helper doing (#17989).
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { asString } from "./decode.mjs";

const TAIL_BYTES = 256 * 1024;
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

/** "ended", "working", or null when the rows leave it to herdr. */
export function transcriptTurn(path) {
  try {
    const { lines, torn } = tail(path, 64 * 1024);
    // A torn last row could be a new prompt; do not reuse an older boundary in that case.
    if (torn) return "working";
    for (const line of lines.reverse()) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { return "working"; }
      if (row?.isSidechain) continue;
      if (row?.type === "system" && row.subtype === "turn_duration") return "ended";
      // Stop-hook summaries can precede a blocked Stop and are not final turn boundaries.
      if (row?.type !== "user" && row?.type !== "assistant") continue;
      const content = asString(row.message?.content) ?? asString(blocksOf(row)[0]?.text);
      if (row.type === "user" && (row.isMeta || (content !== null && /<command-name>|<local-command-stdout>/.test(content)))) continue;
      // Claude Code leaves some finished or interrupted turns without a boundary row. Herdr decides those.
      if (row.type === "assistant" && FINAL_STOPS.includes(row.message?.stop_reason)) return null;
      if (row.type === "user" && content?.startsWith(INTERRUPTED)) return null;
      return "working";
    }
  } catch { return null; }
  return null;
}

const isTurnRow = row => row?.type === "user" || row?.type === "assistant" || row?.type === "torn";

function lastTurnRow(path) {
  for (let want = TAIL_BYTES; ; want *= 8) {
    const { lines, torn, whole } = tail(path, want);
    if (torn) return { type: "torn" };
    for (const line of lines.reverse()) {
      if (!line) continue;
      let row;
      try { row = JSON.parse(line); } catch { return { type: "torn" }; }
      if (isTurnRow(row)) return row;
    }
    if (whole) return null;
  }
}

function endOf(row) {
  if (row?.type === "user" && rowText(row).startsWith(INTERRUPTED)) return "interrupted";
  if (row?.type !== "assistant" || !FINAL_STOPS.includes(row.message?.stop_reason)) return "";
  if (blocksOf(row).some(block => block?.type === "tool_use")) return "";
  return rowText(row).trim() ? "final" : "";
}

// Shell commands and monitors a helper left running wake it again when they end.
function openBackground(rows) {
  const starts = new Set(), open = new Set();
  for (const row of rows) {
    for (const block of blocksOf(row)) {
      if (block?.type === "tool_use" && (block.input?.run_in_background === true || block.name === "Monitor") && block.name !== "Agent") starts.add(block.id);
      if (block?.type === "tool_use" && /^(TaskStop|KillShell)$/.test(block.name)) open.delete(block.input?.task_id || block.input?.shell_id);
      if (block?.type === "tool_result" && starts.has(block.tool_use_id)) {
        const id = /background with ID: ([\w-]+)|Monitor started \(task ([\w-]+)/.exec(resultText(block));
        if (id) open.add(id[1] || id[2]);
      }
    }
    for (const notice of notices(row)) open.delete(notice.id);
  }
  return open.size > 0;
}

function finalText(rows, last) {
  const id = last.message?.id;
  const parts = id ? rows.filter(row => row.type === "assistant" && row.message?.id === id) : [last];
  return parts.map(rowText).filter(Boolean).join("\n").trim();
}

/** { state: working | waiting | completed, reason, finalId, text, lastMs } from the helper's own rows. */
export function helperState(rows) {
  const last = rows.findLast(isTurnRow);
  const lastMs = Date.parse(last?.timestamp || "") || 0;
  const end = endOf(last);
  if (end === "interrupted") return { state: "waiting", reason: "interrupted", finalId: last.uuid || String(lastMs), text: "", lastMs };
  if (end !== "final") return { state: "working", reason: "", finalId: "", text: "", lastMs };
  const done = { finalId: last.uuid || last.message?.id || String(lastMs), text: finalText(rows, last), lastMs };
  return openBackground(rows) ? { state: "waiting", reason: "background", ...done } : { state: "completed", reason: "", ...done };
}

/** The same answer without parsing a long transcript while its helper is still working. */
export function readHelperState(path) {
  const last = lastTurnRow(path);
  return endOf(last) ? helperState(parseRows(path)) : helperState(last ? [last] : []);
}

function notices(row) {
  const text = row?.type === "user" ? rowText(row) : asString(row?.attachment?.prompt) ?? "";
  if (!text.includes("<task-notification>")) return [];
  return [...text.matchAll(/<task-id>([^<]+)<\/task-id>[\s\S]*?<status>([^<]+)<\/status>/g)]
    .map(match => ({ id: match[1], status: match[2] }));
}

/** What the parent session was told about its helpers: launch answers, and one notice per finished run. */
export function parentFacts(rows) {
  const results = new Map(), told = new Map();
  for (const row of rows) {
    const ts = Date.parse(row?.timestamp || "") || 0;
    for (const block of blocksOf(row)) {
      if (block?.type !== "tool_result" || !block.tool_use_id) continue;
      const launchOnly = /^\s*(Async agent launched|Spawned successfully)/.test(resultText(block));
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
  if (notice && notice.ts >= own.lastMs) return { ...own, state: notice.status === "completed" ? "completed" : "stopped" };
  const result = results.get(toolUseId);
  if (result && !result.launchOnly && !(result.ts && own.lastMs > result.ts)) return { ...own, state: "completed" };
  return own;
}
