// Pure helpers for hooks/await-operator.mjs (#9814): read the turn's final assistant text from the
// transcript tail and decide whether it asks the OPERATOR a question. Kept pure and exported so the
// hook test drives the detector directly, without a harness or a hub.
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";

// Transcripts grow to MBs; the final assistant message is at the END at Stop time, so a tail window
// is enough. 128 KiB covers a long closing reply; anything older is not the turn that just ended.
const TAIL_BYTES = 128 * 1024;
const WIDE_TAIL_BYTES = 2 * 1024 * 1024;

/** The verdict zone is the LAST paragraph. A "?" buried mid-reply — a regex like `a?b`, a
 *  rhetorical aside, a question the turn itself went on to answer — is not the session waiting on
 *  anyone; only a reply that ENDS on a question leaves the operator holding the turn. */
function lastParagraph(text) {
  const t = String(text ?? "").replace(/\r\n/g, "\n");
  const paragraphs = t.split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  return paragraphs.at(-1) || "";
}

export function endsWithOperatorQuestion(text) {
  return lastParagraph(text).endsWith("?");
}

function* transcriptWindows(transcriptPath) {
  if (!transcriptPath || !existsSync(transcriptPath)) return;
  const size = statSync(transcriptPath).size;
  if (!size) return;
  for (const limit of [TAIL_BYTES, WIDE_TAIL_BYTES]) {
    const want = Math.min(size, limit);
    const buf = Buffer.alloc(want);
    const f = openSync(transcriptPath, "r");
    try { readSync(f, buf, 0, want, size - want); }
    finally { closeSync(f); }
    const lines = buf.toString("utf8").split("\n");
    if (want < size) lines.shift();
    yield { lines, complete: want === size };
    if (want === size) return;
  }
}

function assistantText(parts) {
  return parts.filter(p => p?.type === "text").map(p => String(p.text ?? "")).join("\n").trim();
}

/** The joined text of the LAST assistant message that carries any. A turn that ends on tool calls
 *  alone has no prose to judge, so it returns "". Every failure reads as "" — no transcript means
 *  no stamp, never a guessed one. */
export function lastAssistantText(transcriptPath) {
  try {
    // CC 2.1.300 writes each API request's system prompt and tools into the transcript: one such row
    // can fill the whole 128 KiB window. Only a window that held NO assistant row at all widens (once);
    // a tool-only final turn still reads as "", never as an older turn's prose.
    for (const { lines } of transcriptWindows(transcriptPath)) {
      let text = "";
      let sawAssistant = false;
      for (const line of lines) {
        // Only a line naming "assistant" is worth a parse; request rows are huge and never one.
        if (!line.includes('"assistant"')) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry?.type !== "assistant") continue;
        sawAssistant = true;
        const parts = Array.isArray(entry.message?.content) ? entry.message.content : [];
        const joined = assistantText(parts);
        if (joined) text = joined;
      }
      if (sawAssistant) return text;
    }
    return "";
  } catch { return ""; }
}

function needsHuman(text) {
  const last = lastParagraph(text);
  return last.endsWith("?") || /\b(?:operator|project owner)\s+(?:must|needs to|has to)\s+decide\b/i.test(last);
}

// Walk back to the prompt, matching successful results before their calls. A PreToolUse
// sidecar also exists for failed requests, so it cannot prove a human was asked (#17185).
export function unfiledQuestionTurn(transcriptPath, lastMessage) {
  if (lastMessage != null && !needsHuman(lastMessage)) return "";
  try {
    for (const { lines, complete } of transcriptWindows(transcriptPath)) {
      const succeeded = new Set();
      let question = lastMessage != null;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.includes('"assistant"') && !line.includes('"user"')) continue;
        let row;
        try { row = JSON.parse(line); } catch { continue; }
        if (row?.isSidechain || row?.isMeta) continue;
        const content = row?.message?.content;
        const parts = Array.isArray(content) ? content : [];
        if (row?.type === "user") {
          const results = parts.filter(p => p?.type === "tool_result");
          if (results.length) {
            for (const result of results) {
              if (result.tool_use_id && !result.is_error) succeeded.add(result.tool_use_id);
            }
            continue;
          }
          if (!question) return "";
          if (row.uuid || row.timestamp) return String(row.uuid || row.timestamp);
          if (complete) return String(i);
          break;
        }
        if (row?.type !== "assistant") continue;
        if (!question) {
          if (!needsHuman(assistantText(parts))) return "";
          question = true;
        }
        for (const p of parts) {
          if (p?.type !== "tool_use" || !succeeded.has(p.id) || !/(^|__)relay_ask$/.test(p.name)) continue;
          if (p.input?.to === "recorder" || /^person:\S/.test(p.input?.to)) return "";
        }
      }
      if (complete && question) return "initial";
    }
  } catch {}
  return "";
}
