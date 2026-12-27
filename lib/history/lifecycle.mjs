import { isOpenCodeAgent } from '../orchestrator-opencode.mjs';
import { join } from 'node:path';
import { children, readJson } from './sources.mjs';
export function lifecycle(scope) {
  const handoffs = new Set(), live = new Set();
  for (const entry of children(join(scope.bus, 'handoffs'))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const record = readJson(join(scope.bus, 'handoffs', entry.name));
    if (record?.projectName === scope.project && record.session_id) handoffs.add(record.session_id);
  }
  for (const entry of children(join(scope.home, '.claude/sessions'))) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const record = readJson(join(scope.home, '.claude/sessions', entry.name));
    const pid = Number(record?.pid || entry.name.replace('.json', ''));
    if (!record?.sessionId || !Number.isSafeInteger(pid) || pid <= 0) continue;
    try { process.kill(pid, 0); live.add(`claude:${record.sessionId}`); } catch {}
  }
  for (const entry of children(scope.bus)) {
    if (!entry.isFile() || !entry.name.startsWith('seat-state-') || !entry.name.endsWith('.json')) continue;
    const record = readJson(join(scope.bus, entry.name));
    if (record?.project !== scope.project || !record.sid) continue;
    const turn = readJson(join(scope.bus, `turnstate-${record.persona}-${scope.project}.json`));
    const heartbeat = Math.max(turn?.lastTranscriptAt || 0, turn?.lastBytesAt || 0, turn?.since || 0);
    if (turn?.phase !== 'working' || Date.now() - heartbeat > 120000) continue;
    const agent = isOpenCodeAgent(record.agent) ? 'opencode' : record.agent;
    live.add(`${agent}:${record.sid}`);
  }
  return { handoffs, live };
}
export function ended(chat, state) {
  if (state.handoffs.has(chat.chat.slice(chat.chat.indexOf(':') + 1))) return 'handed-over';
  if (state.live.has(chat.chat)) return 'open';
  return chat.pending?.length || chat.lastRole === 'person' || chat.question ? 'stopped' : 'ended';
}
