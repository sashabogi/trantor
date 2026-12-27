import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
export function json(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
}
export function lines(path, rows) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  return path;
}
export const at = '2026-01-01T12:00:00.000Z';
export function stores(home, project, suffix = '') {
  const cwd = join(home, 'development', project);
  mkdirSync(cwd, { recursive: true });
  const question = 'Find the größe blue bridge';
  const answer = 'The BLUE bridge is ready.';
  const claude = lines(join(home, '.claude/projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), `claude${suffix}.jsonl`), [
    { type: 'user', sessionId: `claude${suffix}`, cwd, timestamp: at, message: { role: 'user', content: question } },
    { type: 'assistant', timestamp: at, message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private thought' }, { type: 'text', text: answer }] } },
    { type: 'user', timestamp: at, message: { role: 'user', content: '<teammate-message teammate_id="helper">Hidden helper prose\nSecond line</teammate-message>' } },
    { type: 'user', timestamp: at, message: { role: 'user', content: [{ type: 'tool_result', content: 'hidden tool output' }] } },
  ]);
  lines(join(home, '.codex/sessions', `codex${suffix}.jsonl`), [
    { type: 'session_meta', payload: { id: `codex${suffix}`, cwd } },
    { type: 'response_item', timestamp: at, payload: { role: 'user', content: [{ type: 'input_text', text: question }] } },
    { type: 'response_item', timestamp: at, payload: { role: 'assistant', channel: 'analysis', content: [{ type: 'output_text', text: 'private thought' }] } },
    { type: 'response_item', timestamp: at, payload: { role: 'assistant', channel: 'summary', content: [{ type: 'output_text', text: 'private thought summary' }] } },
    { type: 'response_item', timestamp: at, payload: { role: 'assistant', content: [{ type: 'output_text', text: answer }] } },
  ]);
  const hash = createHash('md5').update(cwd).digest('hex');
  lines(join(home, '.kimi/sessions', hash, `kimi${suffix}`, 'context.jsonl'), [
    { role: 'user', timestamp: at, content: question }, { role: 'assistant', timestamp: at, content: answer },
  ]);
  const wireRoot = join(home, '.kimi-code/sessions', `wire${suffix}`);
  json(join(wireRoot, 'state.json'), { id: `wire${suffix}`, cwd });
  lines(join(wireRoot, 'agents/main/wire.jsonl'), [
    { time: Date.parse(at), type: 'context.append_message', message: { role: 'user', content: [{ type: 'text', text: question }] } },
    { agentId: 'helper', time: Date.parse(at), type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text: 'hidden subagent' } } },
    { time: Date.parse(at), type: 'context.append_loop_event', event: { type: 'content.part', part: { type: 'text', text: answer } } },
  ]);
  return { cwd, claude };
}
