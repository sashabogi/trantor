import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, existsSync, cpSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { startTestHub, freePort } from '../lib/test-hub.mjs';
import { drillEnv } from '../drill-env.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { pgTest, postgresConnection } from '../dispatcher/pg-fixture.mjs';
const root = resolve(import.meta.dirname, '../..');
const scratch = join(root, '.agent-bus-out');
mkdirSync(scratch, { recursive: true });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

async function exercise(store, connection = '') {
  const dir = mkdtempSync(join(scratch, 'live-library-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: store, RELAY_DATABASE_URL: connection, RELAY_ORG_ID: `live-library-${process.pid}`,
    RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'live-library-test', RELAY_PUBLIC_PORT: String(publicPort), RELAY_BURST_LIMIT: '5000' };
  let hub;
  const boot = async () => { hub = await startTestHub({ dir, env }); };
  async function request(key, path, data, phone = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const response = await fetch((phone ? `http://127.0.0.1:${publicPort}` : hub.base) + path,
      { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { status: response.status, ...await response.json() };
  }
  const piece = (id, upload, extra = {}, bytes = png) => request(writer, '/live/file', { project: 'alpha', item: id, upload, name: 'frame.png',
    title: '', size: bytes.length, sha256: digest(bytes), offset: 0, data: bytes.toString('base64'), ...extra });
  const mp4 = Buffer.from('00000018667479706d70343200000000', 'hex');
  let writer;
  try {
    await boot();
    const owner = generate();
    assert.equal((await request(owner, '/enroll', { name: 'owner', kind: 'human', token: 'live-library-test' })).status, 200);
    async function enroll(name, project, role, kind = 'agent') {
      const invite = await request(owner, '/invite', { scopes: [{ project, role }] });
      const key = generate();
      assert.equal((await request(key, '/enroll', { name, kind, token: invite.token })).status, 200);
      return key;
    }
    writer = await enroll('maker:alpha', 'alpha', 'write');
    const sibling = await enroll('second:alpha', 'alpha', 'write');
    const phone = await enroll('phone', 'alpha', 'read', 'human');
    const orch = await enroll('coordinator:alpha', 'alpha', 'write');
    assert.equal((await request(orch, '/register', { session: 'coordinator:alpha', project: 'alpha', kind: 'orch' })).status, 200);

    // Versions: madeAt decides the place, not arrival. Numbers are milliseconds; a text madeAt
    // must carry a zone (the sender's client turns a wall clock into milliseconds).
    const film = await request(writer, '/live/item', { project: 'alpha', title: 'A film', kind: 'media' });
    const filmId = film.item.id;
    const v1 = (await piece(filmId, 'v1', { madeAt: 1000, changed: 'first cut' }, mp4)).entry.id;
    const v3 = (await piece(filmId, 'v3', { madeAt: 3000 }, mp4)).entry.id;
    const v2 = (await piece(filmId, 'v2', { madeAt: 2000 }, mp4)).entry.id;
    // A late arrival with an earlier madeAt goes to its place.
    const v2late = (await piece(filmId, 'v2late', { madeAt: 1500, changed: 'cleaned' }, mp4)).entry.id;
    let item = (await request(writer, `/live/item?project=alpha&id=${filmId}`)).item;
    assert.equal(item.versions.length, 4);
    assert.deepEqual(item.versions.map(v => v.version), [1, 2, 3, 4]);
    assert.deepEqual(item.versions.map(v => v.entries.at(-1).id), [v1, v2late, v2, v3]);
    assert.equal(item.versions[0].changed, 'first cut');
    assert.equal(item.versions[0].entries[0].madeAt, 1000);
    // The current version is the newest madeAt.
    assert.equal(item.current, null);
    assert.equal(item.versions.at(-1).entries.at(-1).id, v3);
    assert.deepEqual(item.entries.map(e => e.id), [v1, v2late, v2, v3], 'entries read in madeAt order');
    // A pair: tall and wide share one version through versionOf.
    const tall = (await piece(filmId, 'tall', { madeAt: 4000, format: 'tall' }, mp4)).entry.id;
    const wide = (await piece(filmId, 'wide', { versionOf: tall, format: 'wide' }, mp4)).entry.id;
    item = (await request(writer, `/live/item?project=alpha&id=${filmId}`)).item;
    assert.equal(item.versions.length, 5);
    assert.equal(item.versions.at(-1).entries.length, 2);
    assert.equal(item.versions.at(-1).entries.find(e => e.id === tall).version, item.versions.at(-1).entries.find(e => e.id === wide).version);
    assert.equal(item.versions.at(-1).entries.find(e => e.id === wide).madeAt, 4000);
    // Parts are entries that are no version.
    await piece(filmId, 'keyframe', { role: 'part' }, mp4);
    item = (await request(writer, `/live/item?project=alpha&id=${filmId}`)).item;
    assert.equal(item.versions.length, 5);
    assert.equal(item.parts.length, 1);
    assert.equal(item.parts[0].id, (await request(writer, `/live/item?project=alpha&id=${filmId}`)).item.parts[0].id);
    assert.equal(item.parts[0].version, null);
    for (const bad of [{ madeAt: 'not a date' }, { madeAt: '2026-12-28 14:00' }, { versionOf: 'missing' }, { format: 'square' }, { changed: 'x'.repeat(201) }]) {
      assert.equal((await piece(filmId, `bad-${JSON.stringify(bad).length}`, bad)).status, 400, JSON.stringify(bad));
    }
    // Groups: from the kind until an agent names one.
    assert.equal(item.group, 'Films');

    // Marks: approved and current are a person's alone; waits and old are maker, orchestrator or person.
    assert.equal((await piece(filmId, 'waits-version', { madeAt: 5000 }, mp4)).status, 200);
    assert.equal((await request(writer, '/live/mark', { project: 'alpha', id: filmId, mark: 'waits' })).status, 200, 'the maker may set waits');
    assert.equal((await request(orch, '/live/mark', { project: 'alpha', id: filmId, mark: 'old' })).status, 200, 'the orchestrator may set old');
    assert.equal((await request(sibling, '/live/mark', { project: 'alpha', id: filmId, mark: 'waits' })).status, 403, 'a stranger agent may not mark');
    assert.equal((await request(writer, '/live/mark', { project: 'alpha', id: filmId, mark: 'approved' })).status, 403, 'an agent may not approve');
    assert.equal((await request(orch, '/live/mark', { project: 'alpha', id: filmId, mark: 'approved' })).status, 403, 'an orchestrator may not approve');
    const approved = await request(phone, '/live/mark', { project: 'alpha', id: filmId, mark: 'approved' }, true);
    assert.equal(approved.status, 200, 'a person approves with their key, the phone too');
    assert.equal(approved.item.mark, 'approved');
    assert.equal(approved.item.markBy, 'phone');
    assert.ok(approved.item.markAt > 0);
    assert.equal((await request(writer, '/live/mark', { project: 'alpha', id: filmId, current: v1 })).status, 403, 'an agent may not choose the current version');
    const chosen = await request(phone, '/live/mark', { project: 'alpha', id: filmId, current: v1 }, true);
    assert.equal(chosen.status, 200);
    assert.equal(chosen.item.current, v1);
    assert.equal((await request(phone, '/live/mark', { project: 'alpha', id: filmId, current: 'missing' }, true)).status, 400);
    // A new version of an approved thing stays approved and counts what arrived after the yes.
    const after = await piece(filmId, 'after-approval', { madeAt: 6000 }, mp4);
    assert.equal(after.status, 200);
    item = (await request(writer, `/live/item?project=alpha&id=${filmId}`)).item;
    assert.equal(item.mark, 'approved');
    assert.equal(item.newSinceApproval, 1);
    assert.equal(item.versions.at(-1).entries.at(-1).id, after.entry.id);
    // The person-chosen current stays put.
    assert.equal((await request(phone, '/live/mark', { project: 'alpha', id: filmId, mark: 'approved' }, true)).status, 200);

    // Builds: kept per project, the newest 200; an item answers inApp from them.
    assert.equal((await request(writer, '/live/build', { project: 'alpha', name: '14', has: [{ id: filmId, version: 2 }] })).status, 200);
    const apped = await request(writer, '/live/build', { project: 'alpha', name: '15', app: 'mac' });
    assert.equal(apped.status, 200);
    for (let i = 0; i < 205; i++) assert.equal((await request(writer, '/live/build', { project: 'alpha', name: `b${i}`, has: [] })).status, 200);
    const kept = await request(writer, '/live/build', { project: 'alpha', name: 'last', has: [{ id: filmId, version: 6 }] });
    assert.equal(kept.status, 200);
    assert.equal(kept.kept, 200, 'the newest 200 builds stay per project');

    // The library: things without logs, facets, search, pages, inApp, now.
    const model = await request(writer, '/live/item', { project: 'alpha', title: 'A model', kind: 'model', group: 'Props' });
    assert.equal(model.status, 200);
    assert.equal((await request(writer, '/live/item', { project: 'alpha', title: 'A page', kind: 'page', url: 'http://localhost:3000' })).status, 200);
    for (let i = 0; i < 120; i++) assert.equal((await request(writer, '/live/item', { project: 'alpha', title: `Filler ${i}` })).status, 200);
    let lib = await request(phone, '/live/library?project=alpha', undefined, true);
    assert.equal(lib.status, 200);
    assert.equal(lib.items.length, 100, 'paged at 100');
    assert.equal(lib.total, 123);
    assert.equal(lib.pages, 2);
    assert.equal(lib.page, 1);
    assert.ok(!('log' in lib.items[0]), 'the library carries no logs');
    for (const field of ['id', 'title', 'kind', 'group', 'mark', 'inApp', 'updatedAt', 'versions', 'current']) assert.ok(field in lib.items[0], `library items carry ${field}`);
    const filmLib = await request(phone, '/live/library?project=alpha&q=film', undefined, true);
    const filmSummary = filmLib.items.find(entry => entry.id === filmId);
    assert.equal(filmSummary.group, 'Films');
    assert.equal(filmSummary.versions, 7);
    assert.equal(filmSummary.current.id, v1, 'the person-chosen current entry answers');
    assert.deepEqual(filmSummary.inApp, { build: 'last', since: filmSummary.inApp.since, version: 6 });
    assert.ok(lib.counts.groups.Films >= 1);
    assert.ok(lib.counts.groups.Pages >= 1);
    assert.ok(lib.counts.groups.Props >= 1);
    assert.equal(lib.counts.marks.approved, 1);
    assert.ok(lib.now.some(entry => entry.id === filmId), 'what runs answers in now');
    lib = await request(phone, '/live/library?project=alpha&page=2', undefined, true);
    assert.equal(lib.items.length, 23);
    lib = await request(phone, '/live/library?project=alpha&q=model', undefined, true);
    assert.equal(lib.items.length, 1);
    assert.equal(lib.items[0].title, 'A model');
    lib = await request(phone, '/live/library?project=alpha&group=Films', undefined, true);
    assert.ok(lib.items.every(entry => entry.group === 'Films'));
    assert.ok(lib.items.some(entry => entry.id === filmId));
    assert.equal(lib.counts.marks.approved, 1, 'facets follow the search words, not the chosen group');
    lib = await request(phone, '/live/library?project=alpha&mark=approved', undefined, true);
    assert.deepEqual(lib.items.map(entry => entry.id), [filmId]);
    lib = await request(phone, '/live/library?project=alpha&mark=waits', undefined, true);
    assert.ok(!lib.items.some(entry => entry.id === filmId));
    // Round 2: only a person changes an approved thing — not the maker, not the orchestrator.
    assert.equal((await request(writer, '/live/mark', { project: 'alpha', id: filmId, mark: 'waits' })).status, 403, 'the maker agent may not move an approved thing back to waits');
    assert.equal((await request(writer, '/live/mark', { project: 'alpha', id: filmId, mark: null })).status, 403, 'the maker may not clear the approval');
    assert.equal((await request(orch, '/live/mark', { project: 'alpha', id: filmId, mark: 'old' })).status, 403, 'the orchestrator may not replace the approval');
    assert.equal((await request(phone, '/live/mark', { project: 'alpha', id: filmId, mark: null }, true)).status, 200, 'a person clears it');
    assert.equal((await request(writer, '/live/mark', { project: 'alpha', id: filmId, mark: 'waits' })).status, 200, 'once it is no longer approved the maker may set waits');
    lib = await request(phone, '/live/library?project=beta', undefined, true);
    assert.equal(lib.status, 403, 'another project is not readable');
    lib = await request(writer, '/live/library?project=alpha');
    assert.equal(lib.status, 200);
    assert.equal((await request(writer, '/live/item', { project: 'alpha', id: filmId, group: 'x'.repeat(41) })).status, 400, 'a group is at most 40 chars');
    assert.equal((await request(writer, '/live/item', { project: 'alpha', id: filmId, group: 'Trailers' })).status, 200);
    lib = await request(writer, '/live/library?project=alpha&group=Trailers');
    assert.deepEqual(lib.items.map(entry => entry.id), [filmId]);
    await hub.stop(); await boot();
    lib = await request(writer, '/live/library?project=alpha&group=Trailers');
    assert.deepEqual(lib.items.map(entry => entry.id), [filmId], 'marks, groups and builds survive a restart');
    assert.deepEqual((await request(writer, `/live/item?project=alpha&id=${filmId}`)).item.parts.length, 1);
    // A build may name an item alone; the hub records its current version.
    const bare = await request(writer, '/live/build', { project: 'alpha', name: '16', has: [{ id: filmId }] });
    assert.equal(bare.status, 200);
    lib = await request(writer, `/live/library?project=alpha&q=film`);
    assert.deepEqual(lib.items.find(entry => entry.id === filmId).inApp, { build: '16', since: lib.items.find(entry => entry.id === filmId).inApp.since, version: 1 },
      'a build naming only the item records its person-chosen current version');
    // move-file: an entry moves to another item in the same project, the file goes with it.
    const receiver = await request(writer, '/live/item', { project: 'alpha', title: 'Outtakes' });
    const moved = await request(writer, '/live/move-file', { project: 'alpha', from: after.entry.id, to: receiver.item.id });
    assert.equal(moved.status, 200);
    const filmAfter = (await request(writer, `/live/item?project=alpha&id=${filmId}`)).item;
    assert.ok(!filmAfter.entries.some(entry => entry.id === after.entry.id));
    const receiverView = (await request(writer, `/live/item?project=alpha&id=${receiver.item.id}`)).item;
    assert.ok(receiverView.entries.some(entry => entry.id === after.entry.id && entry.version === 1));
    assert.ok(existsSync(join(dir, 'live', 'alpha', receiver.item.id, after.entry.sha256)), 'the bytes moved with the entry');
    assert.ok(existsSync(join(dir, 'live', 'alpha', filmId, after.entry.sha256)), 'the source keeps the bytes its other entries still use');
    assert.equal((await request(sibling, '/live/move-file', { project: 'alpha', from: after.entry.id, to: filmId })).status, 403, 'a stranger may not move a file');
    assert.equal((await request(writer, '/live/move-file', { project: 'alpha', from: after.entry.id, to: filmId })).status, 200, 'the maker moves it back');
    assert.equal((await request(writer, '/live/move-file', { project: 'beta', from: after.entry.id, to: filmId })).status, 403, 'both must live in one project the caller can read');
    // Round 2, move-file: a twin left in the source keeps its bytes — copy, never take.
    const holder = await request(writer, '/live/item', { project: 'alpha', title: 'Holder', kind: 'media' });
    const h1 = (await piece(holder.item.id, 'h1', {}, png)).entry.id;
    await piece(holder.item.id, 'h2', {}, png); // the same bytes, a second entry
    assert.equal((await request(writer, '/live/move-file', { project: 'alpha', from: h1, to: receiver.item.id })).status, 200);
    assert.ok(existsSync(join(dir, 'live', 'alpha', holder.item.id, digest(png))), 'the twin that stayed behind still has the bytes');
    assert.ok(existsSync(join(dir, 'live', 'alpha', receiver.item.id, digest(png))), 'the moved entry has them too');
    // Round 2, move-file: the film's poster goes with it; the source stops naming what it lost.
    const withPoster = await request(writer, '/live/item', { project: 'alpha', title: 'With poster', kind: 'media' });
    const picEntry = (await piece(withPoster.item.id, 'pic', {}, png)).entry.id;
    const filmEntry = (await piece(withPoster.item.id, 'pfilm', { poster: picEntry }, mp4)).entry.id;
    assert.equal((await request(phone, '/live/mark', { project: 'alpha', id: withPoster.item.id, current: filmEntry }, true)).status, 200);
    // A poster is no version and no part: it doesn't count, get a number, become current or name the group.
    const posterLib = (await request(writer, '/live/library?project=alpha&q=poster')).items[0];
    assert.equal(posterLib.versions, 1, 'the picture is not a version');
    assert.equal(posterLib.current.id, filmEntry, 'the film, not the poster, is the current entry');
    assert.deepEqual(posterLib.poster, { id: picEntry, size: png.length, sha256: digest(png), mime: 'image/png', type: 'image', name: 'frame.png' });
    const posterItem = (await request(writer, `/live/item?project=alpha&id=${withPoster.item.id}`)).item;
    assert.equal(posterItem.versions.length, 1);
    assert.equal(posterItem.versions[0].entries[0].id, filmEntry);
    assert.ok(!posterItem.parts.some(entry => entry.id === picEntry), 'the poster is not a part either');
    assert.equal(posterItem.entries.find(entry => entry.id === picEntry).version, null, 'it gets no version number');
    assert.equal(posterItem.group, 'Films', "the picture doesn't name the group");
    assert.equal((await request(writer, '/live/move-file', { project: 'alpha', from: filmEntry, to: receiver.item.id })).status, 200);
    const withPosterAfter = (await request(writer, `/live/item?project=alpha&id=${withPoster.item.id}`)).item;
    assert.ok(!withPosterAfter.entries.some(entry => entry.id === filmEntry) && !withPosterAfter.entries.some(entry => entry.id === picEntry),
      'the film and its poster both left the source');
    assert.equal(withPosterAfter.current, null, 'the source no longer names the moved entry as current');
    const receiverAfter = (await request(writer, `/live/item?project=alpha&id=${receiver.item.id}`)).item;
    assert.ok(receiverAfter.entries.some(entry => entry.id === picEntry), 'the poster came along');
    assert.equal(receiverAfter.entries.find(entry => entry.id === filmEntry)?.poster, picEntry, 'the moved film still names its poster');
    // madeAt as text is read as written only with a zone; a wall clock is the client's job.
    const clock = await request(writer, '/live/item', { project: 'alpha', title: 'Clock', kind: 'media' });
    const zoned = await piece(clock.item.id, 'zoned', { madeAt: '2027-01-02T12:00:00.000Z' });
    assert.equal(zoned.status, 200);
    assert.equal(zoned.entry.madeAt, Date.parse('2027-01-02T12:00:00.000Z'));
    assert.equal((await piece(clock.item.id, 'naive', { madeAt: '2027-01-02 12:00' })).status, 400, 'a zoneless text madeAt is refused');
    // The item answers inApp, not only the library row.
    const itemInApp = (await request(writer, `/live/item?project=alpha&id=${filmId}`)).item;
    assert.equal(itemInApp.inApp.build, '16', 'GET /live/item carries inApp');
    // ?app=in keeps only what a build has; ?app=out the rest. A thing with no files answers "Other".
    lib = await request(writer, '/live/library?project=alpha&app=in');
    assert.deepEqual(lib.items.map(entry => entry.id), [filmId], 'only what a build names answers app=in');
    lib = await request(writer, '/live/library?project=alpha&app=out');
    assert.ok(lib.items.length > 0 && lib.items.every(entry => entry.id !== filmId), 'app=out is everything else');
    lib = await request(writer, '/live/library?project=alpha&group=Other');
    assert.ok(lib.items.length > 0 && lib.items.every(entry => entry.group === 'Other'), 'a fileless job is reachable as "Other"');
    assert.ok(lib.counts.groups.Other >= 1, 'and it counts as "Other"');
    // The lists carry each entry once: versions and parts answer on the item alone.
    const list = await request(writer, '/live?project=alpha');
    assert.equal(list.status, 200);
    const filmRow = list.items.find(entry => entry.id === filmId);
    assert.ok(filmRow && !('versions' in filmRow) && !('parts' in filmRow), 'GET /live leaves versions and parts out');
    for (const field of ['group', 'mark', 'markAt', 'markBy', 'current', 'inApp']) assert.ok(field in filmRow, `the list rows keep ${field}`);
    const history = await request(writer, '/live/finished?limit=100');
    const historyRow = history.items.find(entry => entry.id === filmId);
    assert.ok(!historyRow || !('versions' in historyRow && 'parts' in historyRow), 'the history carries no versions or parts either');
  } finally { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); }
}
test('Live library, versions, marks, builds: JSON routes, rights and restart', { timeout: 120000 }, () => exercise('json'));
pgTest('Live library, versions, marks, builds: Postgres routes, rights and restart', async () => {
  const c = await postgresConnection();
  const url = c.connectionString || `postgres://${c.user}@localhost:${c.port}/${c.database}?host=${encodeURIComponent(c.host)}`;
  await exercise('pg', url);
});

test('the command knows groups, versions, marks, builds and move-file', async () => {
  const { parseLiveArgs, runLive } = await import('../../bin/live.mjs');
  const { createLiveClient } = await import('../../lib/live-client.mjs');
  assert.deepEqual(parseLiveArgs(['start', 'A film', '--group', 'Films', '--kind', 'media']),
    { action: 'start', value: 'A film', group: 'Films', kind: 'media' });
  assert.deepEqual(parseLiveArgs(['add', 'f.png', '--version-of', 'e1', '--made', '2026-12-28 14:00', '--changed', 'brighter', '--format', 'tall']),
    { action: 'add', value: 'f.png', versionOf: 'e1', made: '2026-12-28 14:00', changed: 'brighter', format: 'tall' });
  assert.deepEqual(parseLiveArgs(['add', 'k.png', '--part']), { action: 'add', value: 'k.png', part: true });
  assert.deepEqual(parseLiveArgs(['build', '14', '--has', 'a', '--has', 'b']), { action: 'build', value: '14', has: ['a', 'b'] });
  assert.deepEqual(parseLiveArgs(['mark', 'waits', '--id', 'x']), { action: 'mark', value: 'waits', id: 'x' });
  assert.deepEqual(parseLiveArgs(['move-file', 'e1', '--to', 'item2']), { action: 'move-file', value: 'e1', to: 'item2' });
  const calls = [];
  const request = async (method, path, body) => {
    calls.push({ method, path, body });
    if (path === '/live/settings') return { enabled: true };
    if (path === '/live/item' && method === 'POST') return { item: { id: 'new-item' } };
    return { ok: true };
  };
  const client = createLiveClient({ request, project: 'alpha', session: 'maker' });
  await client.run({ action: 'mark', id: 'x', value: 'waits' });
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/live/mark', body: { id: 'x', mark: 'waits', project: 'alpha', by: 'maker' } });
  await client.run({ action: 'build', value: '14', has: ['a'], app: 'mac' });
  assert.deepEqual(calls.at(-1).body, { name: '14', app: 'mac', has: [{ id: 'a' }], project: 'alpha', by: 'maker' });
  await client.run({ action: 'move-file', value: 'e1', to: 'i2' });
  assert.deepEqual(calls.at(-1).body, { from: 'e1', to: 'i2', project: 'alpha', by: 'maker' });
  // --made is the sender's wall clock: the client turns it into milliseconds, in the sender's zone.
  const media = Buffer.from([1, 2, 3]).toString('base64');
  await client.run({ action: 'add', value: 'f.mp4', id: 'x', name: 'f.mp4', data: media, made: '2026-12-28 14:00' });
  assert.equal(calls.at(-1).body.madeAt, new Date(2026, 11, 28, 14, 0).getTime(), 'a wall clock becomes milliseconds here');
  await client.run({ action: 'add', value: 'f.mp4', id: 'x', name: 'f.mp4', data: media, made: '2026-12-28T14:00:00.000Z' });
  assert.equal(calls.at(-1).body.madeAt, '2026-12-28T14:00:00.000Z', 'a zoned string goes through as written');
  const output = [];
  assert.equal(await runLive(['start', 'A film', '--group', 'Films'], { client, output: line => output.push(line) }), 0);
  assert.deepEqual(output, ['new-item']);
});

const { createLive, downgradeLiveState, LIVE_LIMITS } = await import('../../hub/live.mjs');
function unit(options = {}) {
  const dir = mkdtempSync(join(scratch, 'live-library-unit-'));
  const state = { peers: {}, liveItems: [], liveUploads: [], liveBuilds: [] };
  const live = createLive({ state, dir, markDirty() {}, stored: async () => {}, emit() {}, now: () => 1000000, ...options });
  return { dir, state, live, close: () => rmSync(dir, { recursive: true, force: true }) };
}
// Rows exactly as the base (a9b7dde) writes them: no group, mark, role, madeAt, changed, format,
// version or versionKey anywhere. A copy of a base database reads right with no migration pass.
function baseRow(i, kind, type, entries) {
  return { id: `item-${i}`, project: 'alpha', title: `Thing ${i}`, by: 'maker:alpha', machine: '', place: '', kind, state: 'done',
    step: '', stepNumber: 0, stepTotal: 0, progress: null, startedAt: 1000 + i, updatedAt: 2000 + i, endedAt: 1500 + i,
    costText: '', leftText: '', note: '', problem: null, offers: [], savedIn: '', log: ['kept line'], url: undefined,
    entries: entries.map((at, j) => ({ id: `e${i}-${j}`, type, mime: 'image/png', title: `Frame ${j}`, at, name: 'frame.png',
      size: png.length, sha256: digest(png), poster: null, _upload: `up-${i}-${j}` })), rev: 1, _key: 'maker-key' };
}
test('a base database upgrades on read and goes back to it without loss', () => {
  const f = unit();
  try {
    const film = baseRow(1, 'media', 'image', [100, 200, 300]);
    const page = baseRow(2, 'page', 'image', []);
    const job = baseRow(3, 'job', 'image', []);
    f.state.liveItems.push(film, page, job);
    f.state.liveBuilds.push({ project: 'alpha', name: '9', app: '', has: [{ id: 'item-1', version: 3 }], at: 400, by: 'maker:alpha' });
    const snapshot = structuredClone({ ...f.state, liveReaders: {} });
    const item = f.live.view(f.live.item('alpha', 'item-1'), true);
    assert.equal(item.group, 'App', 'group comes from the kind, and pictures answer as App since #19385');
    assert.equal(item.mark, null);
    assert.deepEqual(item.versions.map(v => v.version), [1, 2, 3], 'every present file is a version by its arrival');
    assert.equal(item.versions[2].entries[0].madeAt, 300);
    assert.equal(item.current, null);
    assert.deepEqual(item.log, ['kept line']);
    assert.equal(f.live.view(f.live.item('alpha', 'item-2'), true).group, 'Pages');
    assert.equal(f.live.view(f.live.item('alpha', 'item-3'), true).group, 'Other', 'a job without files answers "Other"');
    const lib = f.live.library('alpha', {});
    assert.equal(lib.items.length, 3);
    assert.equal(lib.items.find(row => row.id === 'item-1').inApp.build, '9');
    assert.equal(lib.items.find(row => row.id === 'item-3').group, 'Other');
    assert.equal(lib.counts.groups.App, 1);
    assert.equal(lib.counts.groups.Other, 1);
    // The way back: strip the new fields, keep every file, entry, log and title.
    downgradeLiveState(f.state);
    assert.equal(f.state.liveBuilds, undefined);
    const expected = structuredClone(snapshot);
    delete expected.liveBuilds;
    assert.deepEqual(f.state, expected);
  } finally { f.close(); }
});
test('a refusal at the file limit never deletes bytes a kept entry uses', () => {
  const f = unit({ limits: { ...LIVE_LIMITS, entries: 2 } });
  try {
    const made = f.live.update('alpha', { title: 'Full', kind: 'media' }, { name: 'maker' }).item;
    const row = f.live.lookup('alpha', made.id);
    const put = (upload, bytes) => f.live.upload(row, { upload, name: 'frame.png', title: '', size: bytes.length,
      sha256: digest(bytes), offset: 0, data: bytes.toString('base64') }, {});
    const kept = put('one', png).entry;
    assert.ok(existsSync(join(f.dir, 'alpha', row.id, digest(png))));
    // The same bytes under a new upload join as a second entry sharing the one file.
    const twin = put('two', png).entry;
    assert.notEqual(kept.id, twin.id);
    assert.ok(existsSync(join(f.dir, 'alpha', row.id, digest(png))), 'the shared file stays');
    // At the limit the third upload is refused, and nothing that is kept is touched.
    assert.throws(() => put('three', png), /reached its 2 file limit/);
    assert.equal(row.entries.length, 2);
    assert.ok(existsSync(join(f.dir, 'alpha', row.id, digest(png))), 'the refusal deleted no bytes');
    assert.equal(f.live.read(row, { entry: kept.id, offset: 0, length: 2 }).data, png.subarray(0, 2).toString('base64'), 'the kept entry still reads');
  } finally { f.close(); }
});
test('a poster two films share stays with the one left behind, and goes along too', () => {
  const f = unit();
  try {
    const item = title => f.live.lookup('alpha', f.live.update('alpha', { title, kind: 'media' }, { name: 'maker' }).item.id);
    const from = item('From'), to = item('To');
    const put = (upload, bytes, extra = {}) => f.live.upload(from, { upload, name: 'file', title: '', size: bytes.length,
      sha256: digest(bytes), offset: 0, data: bytes.toString('base64'), ...extra }, {}).entry;
    const film = tail => Buffer.concat([Buffer.from('00000018667479706d70343200000000', 'hex'), Buffer.from(tail)]);
    const poster = put('poster', png), first = put('first', film('1'), { poster: poster.id }), second = put('second', film('2'), { poster: poster.id });
    f.live.moveFile('alpha', { from: first.id, to: to.id }, { name: 'maker' });
    assert.deepEqual(from.entries.map(e => [e.id, e.poster]), [[poster.id, null], [second.id, poster.id]], 'the film left behind keeps its picture');
    const moved = to.entries.find(e => e.id === first.id), copy = to.entries.find(e => e.id === moved.poster);
    assert.ok(copy, 'the moved film has its picture in the new item');
    assert.notEqual(copy.id, poster.id, 'one id never lives in two items');
    for (const row of [from, to]) assert.ok(existsSync(join(f.dir, 'alpha', row.id, digest(png))));
    // The last film that uses it takes the picture itself along.
    f.live.moveFile('alpha', { from: second.id, to: to.id }, { name: 'maker' });
    assert.equal(from.entries.length, 0);
    assert.ok(to.entries.some(e => e.id === poster.id));
  } finally { f.close(); }
});
test('a page stays a page when it holds a picture, and a build tells the open screens', () => {
  const told = [], f = unit({ emit: event => told.push(event) });
  try {
    const page = f.live.lookup('alpha', f.live.update('alpha', { title: 'Four games', kind: 'page' }, { name: 'maker' }).item.id);
    f.live.upload(page, { upload: 'shot', name: 'shot.png', title: '', size: png.length, sha256: digest(png), offset: 0, data: png.toString('base64') }, {});
    assert.equal(f.live.library('alpha').items[0].group, 'Pages');
    told.length = 0;
    const rev = page.rev;
    f.live.build('alpha', { name: '7', has: [{ id: page.id }] }, { name: 'maker' });
    assert.deepEqual(told, [{ type: 'live.updated', project: 'alpha', id: page.id, rev, state: page.state }]);
    assert.equal(page.rev, rev, 'a build is no news about the thing itself: what was seen stays seen');
  } finally { f.close(); }
});
test('removing an item or a project cleans its build rows', () => {
  const f = unit();
  try {
    const a = f.live.update('alpha', { title: 'A', kind: 'media' }, { name: 'maker' }).item;
    const b = f.live.update('alpha', { title: 'B', kind: 'media' }, { name: 'maker' }).item;
    f.live.build('alpha', { name: '1', has: [{ id: a.id }, { id: b.id }] }, { name: 'maker' });
    f.live.build('alpha', { name: '2', has: [{ id: b.id }] }, { name: 'maker' });
    assert.equal(f.state.liveBuilds.length, 2);
    f.live.remove('alpha', a.id);
    // Build 1 still has the other item: that one must not read "not in the app" now.
    assert.deepEqual(f.state.liveBuilds.map(v => [v.name, v.has.map(h => h.id)]), [['1', [b.id]], ['2', [b.id]]]);
    f.live.build('alpha', { name: '3', has: [{ id: b.id }] }, { name: 'maker' });
    f.live.forget('alpha');
    assert.equal(f.state.liveBuilds.length, 0, 'forgetting the project takes its builds');
    assert.equal(f.state.liveItems.length, 0);
  } finally { f.close(); }
});
test('the library answers 40 questions in under 100 ms over 1,000 items of 60 files', () => {
  const f = unit();
  try {
    for (let i = 0; i < 1000; i++) {
      const type = ['image', 'film', 'sound', 'model'][i % 4];
      f.state.liveItems.push({ ...baseRow(i, 'media', type, Array.from({ length: 60 }, (_, j) => 1000 + i * 100 + j)),
        mark: i % 3 === 0 ? 'waits' : i % 7 === 0 ? 'approved' : null, markAt: 100, markBy: 'phone',
        group: i % 5 === 0 ? 'Films' : undefined, current: null });
    }
    f.live.library('alpha', {});
    const questions = [
      {}, { q: 'thing' }, { group: 'Films' }, { mark: 'waits' }, { mark: 'approved' }, { page: 2 }, { page: 3 }, { q: '999' },
    ];
    for (let round = 0; round < 5; round++) {
      for (const question of questions) {
        const start = performance.now();
        const answer = f.live.library('alpha', question);
        const ms = performance.now() - start;
        assert.ok(answer.items.length >= 0);
        assert.ok(ms < 100, `a library answer took ${ms.toFixed(1)} ms`);
      }
    }
  } finally { f.close(); }
});

// #18964.7: a database made by the base must read right under the new hub (the upgrade is the
// lazy derivation — no migration pass), and the way back must lose nothing the base holds.
// 0.18.294, the last release without the library. A shallow clone (GitHub's runner) has to fetch it.
const BASE = '5db798141d0be97dab73cb8751e177cba532554d';
const git = args => spawnSync('git', args, { cwd: root, stdio: 'ignore', timeout: 60000 }).status === 0;
const hasBase = () => git(['cat-file', '-e', `${BASE}^{commit}`]) || (git(['fetch', '-q', '--depth', '1', 'origin', BASE]) && git(['cat-file', '-e', `${BASE}^{commit}`]));
async function spawnHubTree(hubJs, dir, extraEnv = {}) {
  const port = await freePort();
  const env = { ...drillEnv(), RELAY_DATA_DIR: dir, HOME: dir, RELAY_PORT: String(port), PORT: String(port), TRANTOR_NO_UPDATE_CHECK: '1', RELAY_AUTH: 'off', ...extraEnv };
  const proc = spawn('node', [hubJs], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', chunk => { stderr += String(chunk); });
  const base = `http://127.0.0.1:${port}`;
  const gone = () => proc.exitCode !== null || proc.signalCode !== null;
  for (let i = 0; i < 200; i++) {
    if (gone()) throw new Error(`hub exited: ${stderr.slice(-300)}`);
    try { if (await (await fetch(`${base}/health`)).ok) return { base, proc, stderr: () => stderr }; } catch { /* not up yet */ }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  proc.kill();
  throw new Error(`hub did not answer: ${stderr.slice(-300)}`);
}
const stopTree = async hub => { hub.proc.kill(); await new Promise(resolve => hub.proc.once('exit', resolve)); };
test('a base-made database upgrades on the new hub and goes back without loss', { timeout: 180000 }, async t => {
  if (!hasBase()) {
    assert.ok(!process.env.CI, `${BASE} could not be fetched`);
    return t.skip(`needs ${BASE.slice(0, 8)}, which this clone does not have`);
  }
  const tree = join(scratch, 'base-tree-18964');
  rmSync(tree, { recursive: true, force: true });
  mkdirSync(tree, { recursive: true });
  // Read-only export of the base commit; the modules resolve through this tree's node_modules.
  const archive = spawn('git', ['archive', BASE], { cwd: root });
  const tar = spawn('tar', ['-x', '-C', tree]);
  archive.stdout.pipe(tar.stdin);
  // Both have to end well: tar is content with the empty stream of a git that failed.
  await Promise.all([['git archive', archive], ['tar', tar]].map(([name, child]) => new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error(`${name} exited ${code}`)));
  })));
  symlinkSync(join(root, 'node_modules'), join(tree, 'node_modules'));
  const made = mkdtempSync(join(scratch, 'live-base-made-'));
  const upgraded = mkdtempSync(join(scratch, 'live-base-upgraded-'));
  try {
    // 1. The BASE hub makes the database.
    const old = await spawnHubTree(join(tree, 'hub.mjs'), made);
    const call = async (hub, method, path, data) => {
      const response = await fetch(hub.base + path, { method, headers: { 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data) });
      return { status: response.status, ...await response.json() };
    };
    const item = await call(old, 'POST', '/live/item', { project: 'demo', title: 'Base film', kind: 'media' });
    assert.equal(item.status, 200);
    const bytes = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const up = await call(old, 'POST', '/live/file', { project: 'demo', item: item.item.id, upload: 'u1', name: 'frame.png', type: 'image',
      title: '', size: bytes.length, sha256: digest(bytes), offset: 0, data: bytes.toString('base64') });
    assert.equal(up.status, 200);
    assert.equal((await call(old, 'POST', '/live/item', { project: 'demo', id: item.item.id, log: ['base log line'], state: 'done' })).status, 200);
    const before = await call(old, 'GET', `/live/item?project=demo&id=${item.item.id}`);
    assert.equal(before.item.entries.length, 1);
    await stopTree(old);
    // 2. A copy of it boots on the NEW hub: the upgrade is answers, no migration pass.
    cpSync(made, upgraded, { recursive: true });
    const fresh = await startTestHub({ dir: upgraded });
    const library = await call(fresh, 'GET', '/live/library?project=demo');
    assert.equal(library.status, 200);
    assert.equal(library.items.length, 1);
    assert.equal(library.items[0].group, 'App', 'an unnamed picture derives as App since #19385');
    assert.equal(library.items[0].versions, 1, 'every present file is a version by its arrival');
    assert.equal(library.items[0].mark, null);
    const after = await call(fresh, 'GET', `/live/item?project=demo&id=${item.item.id}`);
    assert.deepEqual(after.item.log, ['base log line']);
    assert.equal(after.item.entries.length, 1);
    assert.equal(after.item.entries[0].role, 'version');
    assert.equal(after.item.entries[0].version, 1);
    assert.equal(after.item.versions.length, 1);
    assert.ok(after.item.current === null);
    await fresh.stop();
    // 3. The way back: strip the new fields, and the BASE hub reads the copy losing nothing.
    const downgraded = mkdtempSync(join(scratch, 'live-base-downgraded-'));
    cpSync(upgraded, downgraded, { recursive: true });
    const statePath = join(downgraded, 'bus.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    downgradeLiveState(state);
    assert.equal(state.liveBuilds, undefined);
    const row = state.liveItems.find(r => r.id === item.item.id);
    assert.equal(row.group, undefined); assert.equal(row.mark, undefined); assert.equal(row.current, undefined);
    assert.equal(Object.keys(row.entries[0]).some(k => ['role', 'madeAt', 'changed', 'format', 'versionKey'].includes(k)), false);
    writeFileSync(statePath, JSON.stringify(state));
    const back = await spawnHubTree(join(tree, 'hub.mjs'), downgraded);
    const round = await call(back, 'GET', `/live/item?project=demo&id=${item.item.id}`);
    assert.equal(round.status, 200);
    assert.equal(round.item.title, 'Base film');
    assert.deepEqual(round.item.log, ['base log line']);
    assert.equal(round.item.entries.length, 1);
    assert.equal(round.item.entries[0].sha256, digest(bytes));
    assert.ok(existsSync(join(downgraded, 'live', 'demo', item.item.id, digest(bytes))), 'the file is still there');
    const list = await call(back, 'GET', '/live?project=demo');
    assert.equal(list.items.length, 1);
    await stopTree(back);
    rmSync(downgraded, { recursive: true, force: true });
  } finally {
    rmSync(made, { recursive: true, force: true });
    rmSync(upgraded, { recursive: true, force: true });
    rmSync(tree, { recursive: true, force: true });
  }
});
