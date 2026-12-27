import { open } from 'node:fs/promises';
import { contentText, displayMessage, words, observeTitle } from './text.mjs';
function time(value) {
  if (value === undefined || value === null || value === '') return '';
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : '';
}
function metadata(row, payload) {
  const flags = ['isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly'].flatMap(key => [row[key], payload?.[key]]);
  return flags.includes(true) ? true : flags.includes(false) ? false : undefined;
}
function tools(payload, state) {
  const blocks = Array.isArray(payload.content) ? payload.content : [];
  for (const block of blocks) {
    if (block.type === 'tool_use') state.pending.add(block.id);
    if (block.type === 'tool_result') state.pending.delete(block.tool_use_id);
  }
  for (const call of payload.tool_calls || []) state.pending.add(call.id);
  if (payload.role === 'tool') state.pending.delete(payload.tool_call_id);
  if (['function_call', 'custom_tool_call'].includes(payload.type)) state.pending.add(payload.call_id);
  if (['function_call_output', 'custom_tool_call_output'].includes(payload.type)) state.pending.delete(payload.call_id);
}
function decoded(row, agent, state) {
  if (row.isSidechain) return null;
  if (agent === 'codex') {
    if (row.type !== 'response_item') return null;
    const p = row.payload || {};
    tools(p, state);
    return ['analysis', 'summary'].includes(p.channel) || ['analysis', 'summary'].includes(p.phase) ? null : { ...p, meta: metadata(row, p) };
  }
  if (agent === 'kimi' && row.type?.startsWith('context.')) {
    if (Object.hasOwn(row, 'agentId') && row.agentId !== 'main') return null;
    const event = row.event;
    if (event?.type === 'tool.call') state.pending.add(event.toolCallId);
    if (event?.type === 'tool.result') state.pending.delete(event.toolCallId);
    if (row.type === 'context.append_message' && row.message?.role === 'user') return { ...row.message, meta: metadata(row, row.message) };
    if (event?.type === 'content.part' && event.part?.type === 'text') return { role: 'assistant', content: event.part.text, meta: metadata(row, event) };
    return null;
  }
  const p = row.message || row;
  tools(p, state);
  if (['analysis', 'summary'].includes(p.channel) || ['analysis', 'summary'].includes(p.phase)) return null;
  return { ...p, meta: metadata(row, p) };
}
export function readerState(previous = {}, fallbackAt) {
  return { seat: previous.seat, project: previous.project, contractTitle: previous.contractTitle || '', titleStarted: previous.titleStarted || false, pending: new Set(previous.pending || []), turns: previous.turns || 0, lastRole: previous.lastRole || '', question: previous.question || false,
    lastAt: time(previous.lastAt) || time(previous.endedAt) || time(fallbackAt) };
}
export function acceptRow(row, agent, chat, state) {
  state.lastAt = time(row.timestamp) || time(row.time) || state.lastAt;
  const value = decoded(row, agent, state);
  if (!value) return null;
  const text = contentText(value.content);
  observeTitle(value.role, text, value.meta, state);
  const display = displayMessage(value.role, text, value.meta);
  if (!display) return null;
  if (display.role !== 'note') {
    state.lastRole = display.role;
    state.question = /[?？]\s*$/.test(display.text);
  }
  return { chat, turn: ++state.turns, at: state.lastAt, ...display, normalized: ' ' + words(display.text).join(' ') + ' ' };
}
// Save only a complete line's byte offset; a split UTF-8 character or partial JSON stays in the source.
export async function readRows(source, offset, onRows) {
  const file = await open(source.path, 'r');
  let position = offset, committed = offset, pending = Buffer.alloc(0), rows = [];
  const buffer = Buffer.alloc(256 * 1024);
  try {
    while (position < source.size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(buffer.length, source.size - position), position);
      if (!bytesRead) break;
      position += bytesRead;
      pending = Buffer.concat([pending, buffer.subarray(0, bytesRead)]);
      let from = 0, end;
      while ((end = pending.indexOf(10, from)) !== -1) {
        try { rows.push(JSON.parse(pending.subarray(from, end).toString('utf8'))); } catch {}
        committed += end + 1 - from;
        from = end + 1;
        if (rows.length >= 256) { await onRows(rows, committed); rows = []; }
      }
      pending = pending.subarray(from);
    }
    if (rows.length) await onRows(rows, committed);
    return committed;
  } finally { await file.close(); }
}
