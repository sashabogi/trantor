// Follows a growing Claude Code transcript and keeps only the rows that say what a session is doing (#17989).
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { asString } from "./decode.mjs";
import { rowText } from "./transcript-turn.mjs";

const CHUNK = 4 * 1024 * 1024, KEPT_RESULT = 400;
const KEPT_INPUT = /^(SendMessage|Workflow|Monitor|TaskStop|KillShell)$/;
// Whole API requests are logged too: the largest rows, and they say nothing here.
const NOISE = /"type":"(api-request|data-flow)/;

function slimBlock(block) {
  if (block?.type === "tool_use") return { ...block, input: KEPT_INPUT.test(block.name) || block.input?.run_in_background ? block.input : {} };
  if (block?.type !== "tool_result") return block;
  const text = asString(block.content) ?? (Array.isArray(block.content) ? block.content.map(part => asString(part?.text) ?? "").join("\n") : "");
  return { ...block, content: text.slice(0, KEPT_RESULT) };
}

function slim(row) {
  const { type, uuid, timestamp, isApiErrorMessage, message, attachment } = row;
  if (type === "attachment") return asString(attachment?.prompt)?.includes("<task-notification>") ? { type, timestamp, attachment: { prompt: attachment.prompt } } : null;
  if (type !== "user" && type !== "assistant") return null;
  if (type === "user" && !Array.isArray(message?.content)) {
    const text = rowText(row);
    return { type, uuid, timestamp, message: { content: text.includes("<task-notification>") ? text : text.slice(0, KEPT_RESULT) } };
  }
  return { type, uuid, timestamp, isApiErrorMessage, message: { id: message?.id, stop_reason: message?.stop_reason, content: (message?.content || []).map(slimBlock) } };
}

/** rows() reads what was added since the last call. A half-written last line counts as a torn row. */
export function followTranscript(path) {
  let offset = 0, rest = Buffer.alloc(0), kept = [];
  const take = line => {
    if (!line || NOISE.test(line.slice(0, 600))) return;
    let row;
    try { row = JSON.parse(line); } catch { kept.push({ type: "torn" }); return; }
    const small = slim(row);
    if (small) kept.push(small);
  };
  return function rows() {
    const fd = openSync(path, "r");
    try {
      const size = fstatSync(fd).size;
      if (size < offset) { offset = 0; rest = Buffer.alloc(0); kept = []; }
      while (offset < size) {
        const buffer = Buffer.alloc(Math.min(CHUNK, size - offset));
        const bytes = readSync(fd, buffer, 0, buffer.length, offset);
        if (!bytes) break;
        offset += bytes;
        const data = Buffer.concat([rest, buffer.subarray(0, bytes)]);
        const end = data.lastIndexOf(10);
        for (const line of end < 0 ? [] : data.subarray(0, end).toString("utf8").split("\n")) take(line);
        rest = data.subarray(end + 1);
      }
    } finally { closeSync(fd); }
    return rest.length ? [...kept, { type: "torn" }] : kept;
  };
}
