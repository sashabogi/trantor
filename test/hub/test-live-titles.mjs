import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createLiveClient, liveArguments } from '../../lib/live-client.mjs';
import { createLive } from '../../hub/live.mjs';
import { runLive } from '../../bin/live.mjs';

const scratch = new URL('../../.agent-bus-out/', import.meta.url);
function fixture(t) {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(new URL('live-titles-', scratch));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = { peers: {} };
  const live = createLive({ state, dir, markDirty() {}, stored: async () => {} });
  const actor = { name: 'maker', key: 'fixture' };
  return { state, live, actor };
}
function clientFixture() {
  const calls = [];
  const client = createLiveClient({ project: 'alpha', session: 'maker', request: async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === '/live/settings') return { enabled: true };
    return { item: { id: body.id }, entry: body, complete: true };
  } });
  return { client, calls };
}
test('CLI and MCP client refuse missing or whitespace start titles before any request', async () => {
  const { client, calls } = clientFixture();
  for (const value of [undefined, '', ' \n\t ']) for (const title of [undefined, '', ' \t ']) {
    await assert.rejects(client.run({ action: 'start', value, title }), /title.*trantor live start.*value/);
    const errors = [];
    assert.equal(await runLive([...(value === undefined ? ['start'] : ['start', value]), ...(title === undefined ? [] : ['--title', title])], { client, error: line => errors.push(line) }), 1);
    assert.equal(errors.length, 1); assert.equal(errors[0].split('\n').length, 1);
  }
  assert.equal(calls.length, 0);
});
test('start accepts value or title in MCP and positional or --title in CLI', async () => {
  const { client, calls } = clientFixture();
  for (const [value, title, expected] of [
    [undefined, '  Alias  ', 'Alias'], ['', 'Alias', 'Alias'], [' \t ', 'Alias', 'Alias'],
    ['  Primary  ', undefined, 'Primary'], ['Primary', 'Alias', 'Primary'], ['Primary', ' ', 'Primary'],
  ]) {
    await client.run({ action: 'start', value, title });
    assert.equal(calls.at(-1).body.title, expected);
    const argv = ['start', ...(value === undefined ? [] : [value]), ...(title === undefined ? [] : ['--title', title])];
    const errors = [];
    assert.equal(await runLive(argv, { client, output() {}, error: line => errors.push(line) }), 0);
    assert.deepEqual(errors, []);
    assert.equal(calls.at(-1).body.title, expected);
  }
});
test('named starts and explicit upload titles are preserved; unnamed uploads use filenames', async () => {
  const { client, calls } = clientFixture();
  await client.run({ action: 'start', value: '  A new film  ' });
  assert.equal(calls.at(-1).body.title, 'A new film');
  for (const [name, title, expected] of [['light-the-path.mp4', undefined, 'Light the path'], ['quiet_room.wav', ' \t ', 'Quiet room'], ['still.png', 'My own title', 'My own title'], ['a'.repeat(100) + '.png', '', 'A' + 'a'.repeat(79)]]) {
    await client.run({ action: 'add', id: 'one', name, title, data: Buffer.from('media').toString('base64') });
    assert.equal(calls.at(-1).body.title, expected);
  }
});
test('MCP documents both start title fields', () => {
  assert.match(liveArguments.value.description || '', /start.*title/i);
  assert.match(liveArguments.title.description || '', /start.*value/i);
  const source = readFileSync(new URL('../../mcp.mjs', import.meta.url), 'utf8');
  assert.match(source.match(/server\.tool\("relay_live", "([^\n]+)"/)[1], /start.*value.*title/i);
});
test('hub rejects only new unnamed items and leaves old unnamed items readable and updateable', t => {
  const { live, state, actor } = fixture(t);
  for (const title of [undefined, '', ' \n ']) {
    assert.throws(() => live.update('alpha', { id: 'new', title }, actor), error => error.status === 400 && /title/.test(error.message));
  }
  assert.equal(state.liveItems.length, 0);
  live.update('alpha', { id: 'old', title: 'Named' }, actor);
  live.lookup('alpha', 'old').title = '';
  assert.equal(live.list('alpha')[0].id, 'old');
  assert.equal(live.update('alpha', { id: 'old', step: 'Continuing' }, actor).item.step, 'Continuing');
});
test('hub names uploads from older clients and survives reading saved unnamed entries', t => {
  const { live, actor } = fixture(t);
  live.update('alpha', { id: 'one', title: 'Films' }, actor);
  const bytes = Buffer.from('0000ftypisom');
  const body = { upload: 'film', name: 'light-the-path.mp4', title: '', size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), offset: 0, data: bytes.toString('base64') };
  const row = live.lookup('alpha', 'one');
  assert.equal(live.upload(row, body).entry.title, 'Light the path');
  assert.equal(live.upload(row, body).entry.title, 'Light the path');
  row.entries[0].title = '';
  assert.equal(live.view(row).entries[0].name, 'light-the-path.mp4');
});
