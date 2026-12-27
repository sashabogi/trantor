import { join } from 'node:path';
import { children, readJson } from './sources.mjs';
import { historyTitle } from './text.mjs';
import { asString } from '../decode.mjs';

function taskTitle(record) {
  const summary = asString(record.summary) || '';
  const task = asString(record.state?.task)
    || /(?:^|\n)#{1,6}\s+TASK\s*\n+([^]*?)(?=\n#{1,6}\s|$)/i.exec(summary)?.[1];
  if (!task) return '';
  const title = historyTitle({ role: 'person', text: task.replace(/^\s*[-*]\s+/, '') });
  // A fallback names the task, not the handoff's state and next steps.
  return title.split(/(?<=[.!?])\s/)[0].split(/\s+/).slice(0, 12).join(' ');
}

export function applyHandoffTitles(store, scope) {
  const tasks = new Map();
  for (const entry of children(join(scope.bus, 'handoffs'))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const record = readJson(join(scope.bus, 'handoffs', entry.name));
    // A handoff belongs to its successor, not the session which wrote it.
    if (record?.projectName !== scope.project || !record.claim?.session_id || !record.claim?.agent) continue;
    const title = taskTitle(record);
    const id = `${record.claim.agent}:${record.claim.session_id}`;
    const stamp = Number(record.claim.at) || 0;
    if (title && (!tasks.has(id) || stamp > tasks.get(id).stamp)) tasks.set(id, { title, stamp });
  }
  const entries = [];
  for (const [id, chat] of store.entries('chat')) {
    const task = tasks.get(id);
    if (task && !chat.seat && !chat.personTitle && chat.title !== task.title) {
      entries.push(['chat', id, { ...chat, title: task.title }]);
    }
  }
  if (entries.length) store.write({ entries });
}
