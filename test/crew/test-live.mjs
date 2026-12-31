import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLiveClient } from '../../lib/live-client.mjs';
import { liveBrief } from '../../lib/live-brief.mjs';
import { parseLiveArgs, runLive } from '../../bin/live.mjs';

test('Live command flags, repeated options and quiet old-hub failure', async () => {
  assert.deepEqual(parseLiveArgs(['stop', 'Interrupted', '--line', 'one', '--line', 'two', '--offer', 'Continue']),
    { action: 'stop', value: 'Interrupted', lines: ['one', 'two'], offers: ['Continue'] });
  const errors = [];
  assert.equal(await runLive(['start', 'Example', '--quiet'], { client: { run: async () => { throw new Error('Live is not available on this hub.'); } }, error: s => errors.push(s) }), 0);
  assert.equal(errors.length, 1); assert.match(errors[0], /not available/);
  assert.equal(liveBrief({ enabled: false }), '');
  assert.match(liveBrief({}), /never for text or code/);
});
test('Client uses newest own running item, five second requests and bounded upload pieces', async () => {
  const calls = [];
  const request = async (method, path, body, options) => {
    calls.push({ method, path, body }); assert.equal(options.timeoutMs, path === '/live/file' ? 30000 : 5000);
    if (path === '/live/settings') return { enabled: true };
    if (method === 'GET') return { items: [{ id: 'foreign', by: 'other', state: 'running' }, { id: 'own', by: 'maker', state: 'running' }] };
    if (path === '/live/file') return { complete: true, entry: { id: 'entry' } };
    return { item: { id: body.id || 'created' } };
  };
  const client = createLiveClient({ request, project: 'alpha', session: 'maker', machine: 'host' });
  await client.run({ action: 'step', value: 'Stage two', n: 2 });
  assert.equal(calls.at(-1).body.id, 'own'); assert.equal(calls.at(-1).body.stepNumber, 2);
  await client.run({ action: 'add', id: 'own', name: 'sample.wav', data: Buffer.from('RIFF0000WAVEdata').toString('base64') });
  assert.equal(calls.at(-1).path, '/live/file');
  await client.run({ action: 'done', id: 'own', saved: 'output/' });
  assert.equal(calls.at(-1).body.state, 'done');
  await client.run({ action: 'start', value: 'A page', kind: 'page', url: 'http://localhost:3000' });
  assert.equal(calls.at(-1).body.machine, 'host');
});

const { orchestratorBrief } = await import('../../lib/dispatcher/preflight.mjs');
const { seatRules, leanRules } = await import('../../bin/crew-payload.mjs');
const { validateConfigValue } = await import('../../lib/config-schema.mjs');
test('Live settings and full agent briefs honor the off setting', () => {
  for (const brief of [orchestratorBrief, seatRules]) {
    assert.match(brief({ liveStatus: {} }), /Live: use relay_live/);
    assert.doesNotMatch(brief({ liveStatus: { enabled: false } }), /Live: use relay_live/);
  }
  for (const key of ['live.enabled', 'live.keepDays', 'live.phone']) assert.throws(() => validateConfigValue(key, true), /Unknown/);
  assert.equal(validateConfigValue('live.open', 'sign'), 'sign');
  assert.throws(() => validateConfigValue('live.open', 'always'));
});

const { cpSync, existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs');
const { join, resolve } = await import('node:path');
const { execFile } = await import('node:child_process');
const { promisify } = await import('node:util');
const { startTestHub } = await import('../lib/test-hub.mjs');
const { drillEnv } = await import('../drill-env.mjs');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
const exec = promisify(execFile);
const root = resolve(import.meta.dirname, '../..');
test('Real CLI and plugin MCP without node_modules share an item through a signed isolated hub', { timeout: 45000 }, async () => {
  mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
  const dir = mkdtempSync(join(root, '.agent-bus-out/live-client-'));
  let hub, mcp;
  try {
    hub = await startTestHub({ dir, env: { RELAY_STORE: 'json', RELAY_AUTH: 'enforce', RELAY_ENROLL: 'tofu' } });
    const env = drillEnv({ HOME: dir, AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_URL: hub.base,
      RELAY_PROJECT: 'alpha', RELAY_SESSION: 'maker:alpha', RELAY_AGENT: 'maker', CLAUDE_PROJECT_DIR: dir,
      RELAY_HEARTBEAT_MS: '600000', TRANTOR_NO_UPDATE_CHECK: '1' });
    const cli = async args => (await exec(process.execPath, [join(root, 'bin/cli.mjs'), 'live', ...args], { cwd: dir, env, timeout: 10000 })).stdout.trim();
    const id = await cli(['start', 'A shared model', '--kind', 'model', '--steps', '3']);
    assert.match(id, /^[a-f0-9-]{36}$/);
    await cli(['step', 'First surface', '--n', '1']);
    const file = join(dir, 'picture.png'); writeFileSync(file, Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'));
    await cli(['add', file]);
    const shown = JSON.parse(await cli(['show', '--id', id]));
    assert.equal(shown.item.entries.length, 1); assert.equal(shown.item.stepNumber, 1);
    const snapshot = join(dir, 'plugin');
    for (const name of ['lib', 'bin', 'hooks', 'engine', 'mcp.mjs', 'package.json']) cpSync(join(root, name), join(snapshot, name), { recursive: true });
    assert.equal(existsSync(join(snapshot, 'node_modules')), false);
    mcp = new Client({ name: 'live-test', version: '1' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [join(snapshot, 'mcp.mjs')], cwd: dir, env, stderr: 'pipe' }));
    assert.ok((await mcp.listTools()).tools.some(tool => tool.name === 'relay_live'));
    const result = await mcp.callTool({ name: 'relay_live', arguments: { action: 'note', value: 'Smoother edges', id } });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(JSON.parse(result.content[0].text).item.note, 'Smoother edges');
    await cli(['done', '--saved', 'output/']);
    assert.equal(JSON.parse(await cli(['show', '--id', id])).item.state, 'done');
  } finally { await mcp?.close(); await hub?.stop(); rmSync(dir, { recursive: true, force: true }); }
});
test('A film goes up in half megabyte pieces that a slow line can carry', async () => {
  const film = Buffer.alloc(1300 * 1024, 7), pieces = [];
  const request = async (method, path, body, { timeoutMs }) => {
    if (path === '/live/settings') return { enabled: true };
    const size = Buffer.from(body.data, 'base64').length;
    // 200 KB a second, what a Mac on a busy line had left when 2 MB pieces timed out.
    assert.ok(body.data.length / (200 * 1024) * 1000 < timeoutMs / 2, `${size} bytes within ${timeoutMs} ms`);
    pieces.push([body.offset, size]);
    return { offset: body.offset + size, complete: body.offset + size === film.length, entry: { id: 'film' } };
  };
  const client = createLiveClient({ request, project: 'alpha', session: 'maker' });
  const answer = await client.run({ action: 'add', id: 'own', name: 'film.mp4', data: film.toString('base64') });
  assert.equal(answer.complete, true);
  assert.deepEqual(pieces, [[0, 524288], [524288, 524288], [1048576, 282624]]);
});
test('Unresponsive Live request returns after five seconds', { timeout: 7000 }, async () => {
  const client = createLiveClient({ project: 'alpha', session: 'maker', request: () => new Promise(() => {}) });
  const start = Date.now();
  await assert.rejects(client.run({ action: 'show' }), /5 seconds/);
  assert.ok(Date.now() - start < 6000);
});

test('Client retries a lost upload acknowledgement with the identical piece', async () => {
  const pieces = [];
  const client = createLiveClient({ project: 'alpha', session: 'maker', request: async (method, path, body) => {
    if (path === '/live/settings') return { enabled: true };
    pieces.push(body);
    if (pieces.length === 1) throw Object.assign(new Error('Lost answer'), { retryable: true });
    return { complete: true, entry: { id: 'saved' } };
  } });
  await client.run({ action: 'add', id: 'item', name: 'sample.wav', data: Buffer.from('RIFF0000WAVE').toString('base64') });
  assert.equal(pieces.length, 2); assert.deepEqual(pieces[0], pieces[1]);
});

test('An older hub produces one line and quiet CLI exits zero', { timeout: 10000 }, async () => {
  const { createServer } = await import('node:http');
  const dir = mkdtempSync(join(root, '.agent-bus-out/live-old-'));
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(req.url === '/enroll' ? 200 : 404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const env = drillEnv({ HOME: dir, RELAY_URL: `http://127.0.0.1:${server.address().port}`, RELAY_PROJECT: 'alpha', RELAY_SESSION: 'maker:alpha' });
    const output = await exec(process.execPath, [join(root, 'bin/live.mjs'), 'start', 'Example', '--quiet'], { env, cwd: dir, timeout: 8000 });
    assert.equal(output.stdout, ''); assert.equal(output.stderr.trim(), 'Live: Live is not available on this hub.');
  } finally { await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); }
});

test('Stdin logs preserve UTF-8 across chunks and flush arrivals in batches', async () => {
  const { Readable } = await import('node:stream');
  const parts = [], bytes = Buffer.from('a café\nnext\n');
  const input = Readable.from([bytes.subarray(0, 6), bytes.subarray(6)]);
  assert.equal(await runLive(['log', '-', '--id', 'item'], { input, client: { run: async args => { parts.push(...args.lines); return {}; } } }), 0);
  assert.deepEqual(parts, ['a café', 'next']);
});

test('Disabled hub quietly stops publishing even with no current item or missing file', async () => {
  const output = [], calls = [];
  const client = createLiveClient({ project: 'alpha', session: 'maker', request: async (method, path) => {
    calls.push(path); return { enabled: false, keepDays: 30, phone: true };
  } });
  for (const argv of [['start', 'Ignored'], ['step', 'Ignored'], ['add', '/missing']]) {
    assert.equal(await runLive(argv, { client, output: s => output.push(s), error: s => output.push(s) }), 0);
  }
  assert.deepEqual(output, []); assert.deepEqual(calls, Array(3).fill('/live/settings'));
});
test('Brief hint comes only from the last answer of this hub', async () => {
  const { lastLiveStatus, rememberLiveStatus } = await import('../../lib/live-brief.mjs');
  const hub = 'http://127.0.0.1:48111', other = 'http://127.0.0.1:48112';
  assert.equal(lastLiveStatus(hub), undefined);
  assert.match(liveBrief({ live: { enabled: false } }), /Live:/);
  rememberLiveStatus(hub, { enabled: false }); assert.equal(liveBrief(lastLiveStatus(hub)), '');
  assert.equal(lastLiveStatus(other), undefined);
  rememberLiveStatus(hub, { enabled: true }); assert.match(liveBrief(lastLiveStatus(hub)), /Live:/);
});

const mp4Stub = size => {
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(16, 0); buf.write('ftypisom', 4, 'latin1');
  return buf;
};
test('Adding a film over 20 MB still adds it and returns one plain hint for phone playback', async () => {
  const heavy = mp4Stub(21 * 1024 * 1024), light = mp4Stub(20 * 1024 * 1024);
  const bigModel = Buffer.alloc(21 * 1024 * 1024);
  bigModel.write('glTF', 0, 'latin1'); bigModel.writeUInt32LE(2, 4); bigModel.writeUInt32LE(bigModel.length, 8);
  let pieces = 0;
  const request = async (method, path, body) => {
    if (path === '/live/settings') return { enabled: true };
    pieces++;
    const end = body.offset + Buffer.from(body.data, 'base64').length;
    const type = body.name.endsWith('.glb') ? 'model' : 'film';
    return { offset: end, complete: end === body.size, entry: { id: 'e1', type } };
  };
  const client = createLiveClient({ request, project: 'alpha', session: 'maker' });
  const big = await client.run({ action: 'add', id: 'own', name: 'take 1.mp4', data: heavy.toString('base64') });
  assert.equal(big.complete, true);
  assert.ok(pieces > 1, 'uploaded all pieces');
  assert.match(big.hint ?? '', /21 MB/);
  assert.match(big.hint, /phone/i);
  assert.match(big.hint, /ffmpeg\b.*-movflags \+faststart/);
  const small = await client.run({ action: 'add', id: 'own', name: 'ok.mp4', data: light.toString('base64') });
  assert.equal(small.hint, undefined);
  const model = await client.run({ action: 'add', id: 'own', name: 'mesh.glb', data: bigModel.toString('base64') });
  assert.equal(model.hint, undefined);
  // CLI prints the hint directly for plain `trantor live add`, and keeps valid JSON for `--json`.
  const lines = [], jsonLines = [];
  const dir = mkdtempSync(join(root, '.agent-bus-out/live-hint-'));
  try {
    const file = join(dir, 'render.mp4'); writeFileSync(file, heavy);
    assert.equal(await runLive(['add', file, '--id', 'own'], { client, output: s => lines.push(s) }), 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /21 MB/); assert.match(lines[0], /phone/i); assert.match(lines[0], /-movflags \+faststart/);
    assert.equal(await runLive(['add', file, '--id', 'own', '--json'], { client, output: s => jsonLines.push(s) }), 0);
    assert.match(JSON.parse(jsonLines[0]).hint, /-movflags \+faststart/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('relay_live MCP add returns the heavy-film hint while still adding the file', { timeout: 30000 }, async () => {
  mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
  const dir = mkdtempSync(join(root, '.agent-bus-out/live-mcp-hint-'));
  let hub, mcp;
  try {
    hub = await startTestHub({ dir, env: { RELAY_STORE: 'json', RELAY_AUTH: 'enforce', RELAY_ENROLL: 'tofu' } });
    const env = drillEnv({ HOME: dir, AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_URL: hub.base,
      RELAY_PROJECT: 'alpha', RELAY_SESSION: 'maker:alpha', RELAY_AGENT: 'maker', CLAUDE_PROJECT_DIR: dir,
      RELAY_HEARTBEAT_MS: '600000', TRANTOR_NO_UPDATE_CHECK: '1' });
    mcp = new Client({ name: 'live-hint-test', version: '1' });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, 'mcp.mjs')], cwd: dir, env, stderr: 'pipe' }));
    const started = await mcp.callTool({ name: 'relay_live', arguments: { action: 'start', value: 'Big film', kind: 'media' } });
    const id = JSON.parse(started.content[0].text).item.id;
    const film = join(dir, 'heavy.mp4'); writeFileSync(film, mp4Stub(21 * 1024 * 1024));
    const added = await mcp.callTool({ name: 'relay_live', arguments: { action: 'add', value: film, id } });
    assert.equal(added.isError, undefined, JSON.stringify(added));
    const payload = JSON.parse(added.content[0].text);
    assert.equal(payload.complete, true);
    assert.equal(payload.entry.type, 'film');
    assert.match(payload.hint, /21 MB/);
    assert.match(payload.hint, /phone/i);
    assert.match(payload.hint, /ffmpeg\b.*-movflags \+faststart/);
  } finally { await mcp?.close(); await hub?.stop(); rmSync(dir, { recursive: true, force: true }); }
});
