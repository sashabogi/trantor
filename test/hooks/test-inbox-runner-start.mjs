import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { drillEnv } from '../drill-env.mjs';

const root = new URL('../..', import.meta.url).pathname;
const exec = promisify(execFile);

test('runner start covers startup mail in hooks and MCP, across later turns and sessions', async t => {
  mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
  const home = mkdtempSync(join(root, '.agent-bus-out/inbox-runner-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const boot = Date.now() - 10000;
  // Execute the actual runner export: every CLI turn inherits the same runner clock.
  const source = readFileSync(join(root, 'bin/crew-runner.mjs'), 'utf8');
  const exportText = source.match(/const bootStamp = (`[^`]+`);/)[1];
  const stamp = Function('BOOT_TS', `return ${exportText}`)(boot);
  const runnerStart = execFileSync('/bin/sh', ['-c', stamp + 'printf %s "$TRANTOR_SEAT_BOOT_TS"'], { env: drillEnv(), encoding: 'utf8' });
  assert.equal(runnerStart, String(boot));
  const messages = [
    { id: 1, ts: boot - 1000, from: 'orch:fixture', to: 'seat:fixture', text: 'old backlog' },
    { id: 2, ts: boot + 1000, from: 'orch:fixture', to: 'seat:fixture', text: 'startup contract' },
  ];
  const hub = createServer((req, res) => {
    const url = new URL(req.url, 'http://fixture');
    res.setHeader('content-type', 'application/json');
    if (url.pathname === '/inbox') {
      const since = Number(url.searchParams.get('since'));
      res.end(JSON.stringify({ messages: messages.filter(m => m.id > since), cursor: 2, deliveredUpTo: 0 }));
    } else res.end('{}');
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const env = sub => drillEnv({ HOME: join(home, sub), RELAY_URL: `http://127.0.0.1:${hub.address().port}`,
    RELAY_SESSION: 'seat:fixture', RELAY_PROJECT: 'fixture', TRANTOR_SEAT_BOOT_TS: runnerStart,
    RELAY_INBOX_POLL_MS: '0', RELAY_HEARTBEAT_MS: '600000' });
  const hook = async (sid, overrides = {}) => {
    const child = exec(process.execPath, [join(root, 'hooks/inbox-deliver.mjs')], { cwd: root, env: { ...env('hook'), ...overrides }, timeout: 15000 });
    child.child.stdin.end(JSON.stringify({ session_id: sid, cwd: root, tool_name: 'Bash' }));
    return (await child).stdout;
  };
  const firstHook = await hook('first-session');
  assert.match(firstHook, /startup contract/);
  assert.doesNotMatch(firstHook, /old backlog/);
  assert.doesNotMatch(await hook('first-session'), /startup contract|old backlog/);
  assert.doesNotMatch(await hook('next-session'), /startup contract|old backlog/);
  assert.doesNotMatch(await hook('solo', { ...env('solo'), TRANTOR_SEAT_BOOT_TS: '' }), /startup contract|old backlog/);
  const mcp = async (sub, runner = runnerStart) => {
    const client = new Client({ name: 'runner-start-test', version: '1' });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'mcp.mjs')], cwd: root,
        env: { ...env(sub), TRANTOR_SEAT_BOOT_TS: runner }, stderr: 'pipe' }));
      return JSON.stringify(await client.callTool({ name: 'relay_inbox', arguments: {} }));
    } finally { await client.close(); }
  };
  const firstMcp = await mcp('mcp');
  assert.match(firstMcp, /startup contract/);
  assert.doesNotMatch(firstMcp, /old backlog/);
  assert.doesNotMatch(await mcp('mcp'), /startup contract|old backlog/);
  assert.doesNotMatch(await mcp('solo-mcp', ''), /startup contract|old backlog/);
});
