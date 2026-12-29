import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isBoilerplatePrompt, isHarnessInjection } from "./focus-title.mjs";

// Reuse the focus hook's machine markers without its length/ack rules: even "yes" can answer an ask.
// These extra beginnings are machine traffic too, but do not change focus or history rendering.
const CHAT_MACHINE_PREFIXES = ["Another Claude session sent a message", "Stop hook feedback", "<event", "FIRST run `trantor claim`"];
export function isPersonPrompt(text) {
  if (text !== String(text ?? "")) return false;
  const value = text.trim();
  return !!value && !CHAT_MACHINE_PREFIXES.some(prefix => value.startsWith(prefix)) &&
    !isHarnessInjection(value) && !isHarnessInjection(value, true) &&
    !isBoilerplatePrompt(value) && !isBoilerplatePrompt(value, true);
}

const TAIL_BYTES = 256 * 1024;
function textOf(content) {
  if (content === String(content ?? "")) return content;
  if (!Array.isArray(content)) return "";
  return content.filter(block => block?.type === "text" && block.text === String(block.text ?? ""))
    .map(block => block.text).join("\n");
}

// null means unreadable; zero means readable, with no person words in the bounded tail.
export function lastPersonPromptAt(path) {
  let fd;
  try {
    fd = openSync(path, "r");
    const stat = fstatSync(fd);
    if (!stat.isFile()) return null;
    const size = Math.min(stat.size, TAIL_BYTES);
    const buffer = Buffer.alloc(size);
    const read = readSync(fd, buffer, 0, size, stat.size - size);
    const lines = buffer.subarray(0, read).toString("utf8").split("\n");
    if (stat.size > size) lines.shift();
    let latest = 0;
    for (const line of lines) {
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row || row.isMeta || row.isSidechain) continue;
      let person = false;
      if (row.type === "user") {
        const text = textOf(row.message?.content);
        person = row.promptSource === "typed" ? !!text.trim()
          : row.promptSource === undefined && isPersonPrompt(text);
      } else if (row.type === "queue-operation" && row.operation === "enqueue") {
        person = isPersonPrompt(textOf(row.content));
      }
      const at = Date.parse(row.timestamp);
      if (person && Number.isFinite(at)) latest = Math.max(latest, at);
    }
    return latest;
  } catch { return null; }
  finally { if (fd !== undefined) closeSync(fd); }
}
