#!/usr/bin/env node
// #15454: large assignments must not expand into full card reads.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { drillEnv } from '../drill-env.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const outDir = join(root, '.agent-bus-out');
mkdirSync(outDir, { recursive: true });
const dir = mkdtempSync(join(outDir, 'mine-bounded-'));
const now = Date.now();
const day = 86400000;
const session = 'miner:bounded';
const tasks = Array.from({ length: 150 }, (_, i) => ({
  id: i + 1, assignee: session, status: ['todo', 'testing', 'doing'][i % 3],
  difficulty: 'easy', title: `shared card ${i + 1}\n${'long title '.repeat(40)}`,
  ts: now - (150 - i) * 1000, updated: now - (150 - i) * 1000,
  log: [{ by: 'fixture', text: 'PRIVATE NOTE '.repeat(1000) }],
}));
// Both old and recent terminal cards must stay out of the kickoff work list.
for (const [index, status, age] of [[149, 'done', 8], [148, 'failed', 8], [147, 'done', 1], [146, 'failed', 1]]) {
  Object.assign(tasks[index], { status, ts: now - age * day, updated: now - age * day });
}
const requests = [];
const hub = createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/tasks') requests.push(url);
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(url.pathname === '/tasks' ? { tasks } : {}));
});
await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
const client = new Client({ name: 'bounded-mine-drill', version: '1' });
try {
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'mcp.mjs')], cwd: dir,
    env: drillEnv({ HOME: dir, AGENT_BUS_DIR: join(dir, '.agent-bus'), CLAUDE_PROJECT_DIR: dir,
      RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_SESSION: session, RELAY_PROJECT: 'bounded', RELAY_HEARTBEAT_MS: '600000' }), stderr: 'pipe' }));
  const read = async args => (await client.callTool({ name: 'relay_board', arguments: args })).content[0].text;
  const result = await read({ mine: true });
  assert.ok(result.length < 10000, `response is ${result.length} characters`);
  const lines = result.split('\n');
  assert.equal(lines.length, 41);
  const ids = [...result.matchAll(/^#(\d+) /gm)].map(m => Number(m[1]));
  const expected = tasks.filter(t => t.status === 'doing').sort((a, b) => b.updated - a.updated).slice(0, 40).map(t => t.id);
  assert.deepEqual(ids, expected);
  assert.equal(lines[40], '106 more; read one with relay_board({card})');
  assert.ok(lines.slice(0, 40).every(line => line.includes('doing') && line.includes('easy') && line.length < 160));
  assert.ok(!result.includes('PRIVATE NOTE') && !result.includes('related done cards:'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].searchParams.get('card'), null);

  // Reduce active work to expose ordering and terminal-card exclusion below the cap.
  tasks.splice(0, 140);
  const small = await read({ mine: true });
  assert.deepEqual([...small.matchAll(/^#(\d+) /gm)].map(m => Number(m[1])), [144, 141, 146, 143, 145, 142]);
  assert.ok([147, 148, 149, 150].every(id => !small.includes(`#${id} `)));
  tasks.splice(0, 6);
  assert.equal(await read({ mine: true }), `bounded: no cards assigned to ${session} in doing/testing/todo`);
  const single = await read({ card: 148 });
  assert.ok(single.includes('PRIVATE NOTE') && single.includes('notes (1):') && single.includes('related done cards:'));
  console.log('bounded mine: 150-card size, order, cap, terminal exclusion, empty list, summaries, single-card detail passed');
} finally {
  await client.close();
  await new Promise(resolve => hub.close(resolve));
  rmSync(dir, { recursive: true, force: true });
}
