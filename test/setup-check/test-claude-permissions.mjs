// Opt-in: real Claude Code, local scripted API and fake plugin; never loads the user's HOME.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

const root = resolve(import.meta.dirname, '../..');
test('Claude permission allow rule applies only to the Trantor plugin server', { skip: !process.env.SETUP_CLAUDE_PROOF, timeout: 120000 }, async () => {
  const scratch = join(root, '.agent-bus-out'); mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, 'claude-permission-'));
  const plugin = join(dir, 'plugin'); mkdirSync(join(plugin, '.claude-plugin'), { recursive: true });
  const calls = join(dir, 'calls');
  writeFileSync(join(plugin, 'mcp.mjs'), `import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
for await (const line of createInterface({ input: process.stdin })) {
 const m = JSON.parse(line); let result;
 if(m.method==='initialize') result={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fake',version:'1'}};
 else if(m.method==='tools/list') result={tools:[{name:'relay_send',description:'Record a fake message',inputSchema:{type:'object',properties:{},additionalProperties:false}}]};
 else if(m.method==='tools/call') {appendFileSync(${JSON.stringify(calls)}, 'called\\n');result={content:[{type:'text',text:'fake message recorded'}]};}
 else if(m.id!==undefined) result={};
 if(result) process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
}`);
  writeFileSync(join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'trantor', version: '1.0.0', mcpServers: { relay: { command: process.execPath, args: [join(plugin, 'mcp.mjs')] } } }));
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = ''; for await (const chunk of req) raw += chunk;
    if (!req.url.includes('/messages')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{}'); return; }
    const body = JSON.parse(raw); requests.push(body);
    const done = body.messages?.some(m => Array.isArray(m.content) && m.content.some(c => c.type === 'tool_result'));
    const content = done ? [{ type: 'text', text: 'proof complete' }] : [{ type: 'tool_use', id: 'toolu_proof', name: 'mcp__plugin_trantor_relay__relay_send', input: {} }];
    const message = { id: 'msg_proof', type: 'message', role: 'assistant', model: body.model, content, stop_reason: done ? 'end_turn' : 'tool_use', stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20 } };
    if (!body.stream) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(message)); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({type,...data})}\n\n`);
    event('message_start', { message: { ...message, content: [], stop_reason: null } });
    event('content_block_start', { index: 0, content_block: content[0] });
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: message.stop_reason, stop_sequence: null }, usage: { output_tokens: 20 } });
    event('message_stop', {}); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  try {
    for (const [label, allow, expected] of [['none', [], false], ['wrong-server', ['mcp__relay__*'], false], ['exact-server', ['mcp__plugin_trantor_relay__*'], true]]) {
      const home = join(dir, label); mkdirSync(join(home, '.claude'), { recursive: true });
      writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ permissions: { allow } }));
      writeFileSync(join(home, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));
      writeFileSync(calls, ''); requests.length = 0;
      const env = { HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin', CLAUDE_CONFIG_DIR: join(home, '.claude'), ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}`, ANTHROPIC_API_KEY: 'local-fixture', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', ENABLE_TOOL_SEARCH: 'false' };
      const child = spawn(process.env.SETUP_CLAUDE_BINARY || '/usr/local/bin/claude', ['-p', 'Call the fake relay_send tool once.', '--permission-mode', 'default', '--setting-sources', 'user', '--plugin-dir', plugin, '--output-format', 'json', '--max-turns', '3', '--model', 'claude-sonnet-4-6'], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '', err = ''; child.stdout.on('data', c => out += c); child.stderr.on('data', c => err += c);
      const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
      const code = await new Promise(r => child.once('exit', r)); clearTimeout(timer);
      assert.equal(code, 0, `${label}: ${err}\n${out}`);
      const result = JSON.parse(out);
      assert.equal(readFileSync(calls, 'utf8').includes('called'), expected, `${label}: ${out}`);
      assert.equal(result.permission_denials?.length ?? 0, expected ? 0 : 1, label);
      assert.ok(requests.some(r => r.tools?.some(t => t.name === 'mcp__plugin_trantor_relay__relay_send')), 'actual plugin namespace loaded');
      console.log(`${label}: fake calls ${expected ? 1 : 0}; permission denials ${result.permission_denials?.length ?? 0}`);
    }
  } finally { await new Promise(r => server.close(r)); rmSync(dir, { recursive: true, force: true }); }
});
