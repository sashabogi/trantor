import { basename, dirname } from "node:path";

export function kimiWireSessionId(path) {
  return basename(path) === "wire.jsonl" && basename(dirname(path)) === "main"
    && basename(dirname(dirname(path))) === "agents" ? basename(dirname(dirname(dirname(path)))) : "";
}

// A wire tool call is only evidence after its matching successful result, never on dispatch.
export function decodeKimiWire(rows, { transcriptPath = "", cwd = "", sessionId = "" }) {
  const record = { id: kimiWireSessionId(transcriptPath) || sessionId, agent: "kimi", cwd,
    model: "", branch: "", messages: [], calls: [] };
  const pending = new Map();
  for (const row of rows) {
    if (row.agentId !== "main" || !Number.isFinite(row.time)) continue;
    const timestamp = new Date(row.time).toISOString();
    if (row.type === "profile.bind") {
      record.cwd = row.environmentDisclosure?.cwd || record.cwd;
      record.model = row.modelAlias || record.model;
    }
    if (row.type === "context.append_message" && row.message?.role === "user") {
      const text = (row.message.content || []).filter(p => p.type === "text").map(p => p.text).join("");
      if (text.trim()) record.messages.push({ role: "user", text, timestamp });
    }
    if (row.type !== "context.append_loop_event") continue;
    const event = row.event;
    if (event?.type === "content.part" && event.part?.type === "text" && event.part.text?.trim()) {
      record.messages.push({ role: "assistant", text: event.part.text, timestamp });
    }
    if (event?.type === "tool.call" && event.toolCallId) {
      pending.set(event.toolCallId, { name: event.name, input: event.args || {}, cwd: record.cwd, timestamp });
    }
    if (event?.type === "tool.result") {
      const call = pending.get(event.toolCallId);
      pending.delete(event.toolCallId);
      if (call && event.result?.isError === false) record.calls.push(call);
    }
  }
  return record;
}
