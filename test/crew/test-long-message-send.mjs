import '../isolate-bus.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { drillEnv, reapOnExit } from '../drill-env.mjs';
import { ended } from '../lib/waits.mjs';

test('relay_send reports the seat cap after sending all 4,000 characters', { timeout: 15000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'long-message-send-')), sends = [];
  const hub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (req.url === '/send') sends.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url === '/send' ? { id: sends.length } : { ok: true, sendIds: true, messages: [], peers: [], tasks: [] }));
    });
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const mcp = reapOnExit(spawn(process.execPath, [process.env.LONG_MESSAGE_MCP || fileURLToPath(new URL('../../mcp.mjs', import.meta.url))], {
    cwd: home, stdio: ['pipe', 'pipe', 'ignore'], env: { ...drillEnv({ HOME: home }),
      RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_SESSION: 'lead:sample', RELAY_PROJECT: 'sample', TRANTOR_SEAT: 'sample' },
  }));
  t.after(async () => {
    mcp.kill('SIGKILL');
    await ended(mcp);
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const waiting = new Map();
  const lines = createInterface({ input: mcp.stdout });
  lines.on('line', line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); });
  let id = 0;
  const rpc = (method, params) => new Promise(resolve => {
    waiting.set(++id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'drill', version: '0' } });
  const text = ('POINT ONE\n' + 'context '.repeat(250) + '\nPOINT TWO: keep every recording\n').padEnd(3989, 'z') + 'POINT THREE';
  assert.equal(text.length, 4000);
  const { result } = await rpc('tools/call', { name: 'relay_send', arguments: { to: 'codex:sample', text } });
  assert.ok(!result.isError, JSON.stringify(result));
  assert.equal(sends.length, 1);
  assert.equal(sends[0].text, text);
  assert.match(result.content[0].text, /Long message \(4,000 characters; seat wake cap 2,000\)/);
  assert.match(result.content[0].text, /whole text.*\.agent-bus-out/);
  assert.match(result.structuredContent.delivery, /seat wake cap 2,000/);
  const short = await rpc('tools/call', { name: 'relay_send', arguments: { to: 'codex:sample', text: 'short'.padEnd(2000, '.') } });
  assert.ok(!short.result.content[0].text.includes('Long message'));
});
