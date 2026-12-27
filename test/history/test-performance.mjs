import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openHistory } from '../../lib/history/index.mjs';
import { lines, at } from './fixtures.mjs';
const root = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
mkdirSync(root, { recursive: true });
const home = mkdtempSync(join(root, 'history-speed-'));
const env = { ...process.env, HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'), TRANTOR_DEV_ROOT: join(home, 'development') };
try {
  const cwd = join(home, 'development/harbor');
  mkdirSync(cwd, { recursive: true });
  for (let chat = 0; chat < 300; chat++) {
    const rows = [{ type: 'session_meta', payload: { id: `chat-${chat}`, cwd } }];
    for (let turn = 0; turn < 50; turn++) rows.push({ type: 'response_item', timestamp: at, payload: { role: turn % 2 ? 'assistant' : 'user', content: `Message ${turn}: the größe blue bridge in district ${chat}.` } });
    lines(join(home, '.codex/sessions', `chat-${chat}.jsonl`), rows);
  }
  const h = openHistory('harbor', { env });
  await h.update();
  const start = performance.now();
  const result = h.search({ query: '"blue bridge" GROSSE' });
  const searchMs = performance.now() - start;
  const updateStart = performance.now();
  await h.update();
  const updateMs = performance.now() - updateStart;
  assert.equal(result.total, 15000);
  assert.equal(result.chats, 300);
  assert.ok(searchMs < 100, `search took ${searchMs.toFixed(1)}ms`);
  assert.ok(updateMs < 1000, `unchanged update took ${updateMs.toFixed(1)}ms`);
  h.close();
  console.log(`history speed: 4 assertions passed; 300 chats, 15000 messages; search ${searchMs.toFixed(1)}ms; unchanged update ${updateMs.toFixed(1)}ms`);
} finally { rmSync(home, { recursive: true, force: true }); }
