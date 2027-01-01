import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { startTestHub, freePort } from '../lib/test-hub.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { pgTest, postgresConnection } from '../dispatcher/pg-fixture.mjs';
import { createLive, downgradeLiveState } from '../../hub/live.mjs';
import { parseLiveArgs } from '../../bin/live.mjs';
import { createLiveClient } from '../../lib/live-client.mjs';

const root = resolve(import.meta.dirname, '../..');
const scratch = join(root, '.agent-bus-out');
mkdirSync(scratch, { recursive: true });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
const mp4 = Buffer.from('00000018667479706d70343200000000', 'hex');

function unitFixture() {
  let now = 1_000_000;
  const dir = mkdtempSync(join(scratch, 'live-tidy-unit-'));
  const state = { peers: {}, liveItems: [], liveUploads: [], liveBuilds: [], tasks: [] };
  const events = [];
  const live = createLive({ state, dir, now: () => now, markDirty() {}, stored: async () => {}, emit: e => events.push(e) });
  const upload = (row, id, bytes = png, extra = {}) => live.upload(row, {
    upload: id, name: bytes === mp4 ? 'clip.mp4' : 'shot.png', title: '',
    size: bytes.length, sha256: digest(bytes), offset: 0, data: bytes.toString('base64'), ...extra,
  }, { name: 'maker:alpha', key: 'maker-key' });
  return { dir, state, events, live, upload, advance: ms => { now += ms; }, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test('new versions and parts after approval keep approved and count newSinceApproval', t => {
  const f = unitFixture(); t.after(f.close);
  const created = f.live.update('alpha', { title: 'Machines panel', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item;
  const row = f.live.lookup('alpha', created.id);
  const first = f.upload(row, 'u1').entry;
  f.advance(5000);
  const approved = f.live.mark('alpha', { id: created.id, mark: 'approved' }, { name: 'owner' }).item;
  assert.equal(approved.mark, 'approved');
  assert.equal(approved.newSinceApproval, 0);
  const yesAt = approved.markAt;

  // Same tick and later ticks: new version and new part stay approved and increment newSinceApproval.
  const v2 = f.upload(row, 'u2').entry;
  f.advance(3000);
  const part = f.upload(row, 'u3', png, { role: 'part' }).entry;
  // A poster paired with a film counts once (the film, not the poster).
  const poster = f.upload(row, 'u4', png).entry;
  const film = f.upload(row, 'u5', mp4, { poster: poster.id }).entry;

  const view = f.live.view(row, true);
  assert.equal(view.mark, 'approved', 'adding files after yes never resets mark to waits');
  assert.equal(view.markAt, yesAt, 'original approval time stays');
  assert.equal(view.markBy, 'owner', 'original approver stays');
  assert.equal(view.newSinceApproval, 3, 'counts v2, part and film, excluding the poster');
  assert.equal(view.entries.find(e => e.id === first.id).afterApproval, false);
  assert.equal(view.entries.find(e => e.id === v2.id).afterApproval, true);
  assert.equal(view.entries.find(e => e.id === part.id).afterApproval, true);
  assert.equal(view.entries.find(e => e.id === film.id).afterApproval, true);

  const activeLib = f.live.library('alpha');
  assert.equal(activeLib.items.length, 0, 'auto-put-away approved item leaves default active library');
  assert.equal(activeLib.counts.putAway, 1);
  assert.equal(activeLib.counts.marks.approved, 0);
  const libRow = f.live.library('alpha', { shelf: 'all' }).items.find(i => i.id === created.id);
  assert.equal(libRow.mark, 'approved');
  assert.equal(libRow.newSinceApproval, 3);

  // Explicit waits with a reason moves it back to waits, remembers why, and resets newSinceApproval.
  const reAsked = f.live.mark('alpha', { id: created.id, mark: 'waits', reason: 'Updated spacing for narrow screens' }, { name: 'maker:alpha' }).item;
  assert.equal(reAsked.mark, 'waits');
  assert.equal(reAsked.waitReason, 'Updated spacing for narrow screens');
  assert.equal(reAsked.newSinceApproval, 0);

  // Approving again clears waitReason and afterApproval markers.
  const approvedAgain = f.live.mark('alpha', { id: created.id, mark: 'approved' }, { name: 'owner' }).item;
  assert.equal(approvedAgain.mark, 'approved');
  assert.equal(approvedAgain.waitReason, '');
  assert.equal(approvedAgain.newSinceApproval, 0);
  assert.ok(approvedAgain.entries.every(e => e.afterApproval === false));

  // Downgrade strips waitReason and _afterApproval cleanly.
  downgradeLiveState(f.state);
  assert.equal(row.waitReason, undefined);
  assert.ok(row.entries.every(e => e._afterApproval === undefined));
});

test('HTTP /live/mark: only maker or orchestrator with a nonblank reason may ask again on an approved item', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-http1-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce',
    RELAY_BOOTSTRAP_TOKEN: 'tidy-test', RELAY_PUBLIC_PORT: String(publicPort) };
  const hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data, pub = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch((pub ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'tidy-test' })).status, 200);
  const enroll = async (name, role, kind = 'agent') => {
    const inv = await req(owner, '/invite', { scopes: [{ project: 'alpha', role }] });
    const k = generate();
    assert.equal((await req(k, '/enroll', { name, kind, token: inv.token })).status, 200);
    return k;
  };
  const maker = await enroll('maker:alpha', 'write');
  const stranger = await enroll('other:alpha', 'write');
  const phone = await enroll('phone', 'read', 'human');
  const created = await req(maker, '/live/item', { project: 'alpha', title: 'Screen', kind: 'media', state: 'done' });
  const id = created.item.id;
  assert.equal((await req(phone, '/live/mark', { project: 'alpha', id, mark: 'approved' }, true)).status, 200);

  // New file keeps it approved and counts newSinceApproval.
  const add = await req(maker, '/live/file', {
    project: 'alpha', item: id, upload: 'f1', name: 'a.png', title: 'After yes',
    size: png.length, sha256: digest(png), offset: 0, data: png.toString('base64'),
  });
  assert.equal(add.status, 200);
  const after = (await req(phone, `/live/item?project=alpha&id=${id}`, undefined, true)).item;
  assert.equal(after.mark, 'approved');
  assert.equal(after.newSinceApproval, 1);

  // Maker without a reason is refused; stranger with a reason is refused.
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id, mark: 'waits' })).status, 403);
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id, mark: 'waits', reason: '   ' })).status, 403);
  assert.equal((await req(stranger, '/live/mark', { project: 'alpha', id, mark: 'waits', reason: 'Trying anyway' })).status, 403);

  // Maker with an explicit reason moves it to waits and records why.
  const asked = await req(maker, '/live/mark', { project: 'alpha', id, mark: 'waits', reason: 'Changed contrast after dark mode check' });
  assert.equal(asked.status, 200);
  assert.equal(asked.item.mark, 'waits');
  assert.equal(asked.item.waitReason, 'Changed contrast after dark mode check');
  assert.equal(asked.item.newSinceApproval, 0);
});

test('CLI and live client pass reason on mark waits', async () => {
  assert.deepEqual(parseLiveArgs(['mark', 'waits', '--id', 'x', '--reason', 'New footer']),
    { action: 'mark', value: 'waits', id: 'x', reason: 'New footer' });
  const calls = [];
  const client = createLiveClient({
    project: 'alpha', session: 'maker',
    request: async (method, path, body) => { calls.push({ method, path, body }); return path === '/live/settings' ? { enabled: true } : { ok: true }; },
  });
  await client.run({ action: 'mark', id: 'x', value: 'waits', reason: 'New footer' });
  assert.deepEqual(calls.at(-1).body, { id: 'x', mark: 'waits', reason: 'New footer', project: 'alpha', by: 'maker' });
});

test('put away records who, when and reason, never deletes files, and bring back restores it', t => {
  const f = unitFixture(); t.after(f.close);
  const made = f.live.update('alpha', { title: 'Lighting test', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item;
  const row = f.live.lookup('alpha', made.id);
  const pic = f.upload(row, 'p1').entry;
  assert.equal(f.live.view(row).putAway, null);
  assert.equal(f.live.settings().autoPutAway, true);

  // Put away sets who, when, reason, keeps files readable, hides from /live/all, shows in /live/done.
  f.advance(2000);
  const shelved = f.live.putAway('alpha', { id: made.id, reason: 'put_away' }, { name: 'owner' }).item;
  assert.equal(shelved.putAway.by, 'owner');
  assert.equal(shelved.putAway.reason, 'put_away');
  assert.ok(shelved.putAway.at > 0);
  assert.equal(f.live.read(row, { entry: pic.id, offset: 0, length: png.length }).sha256, digest(png), 'files stay intact');
  assert.equal(f.live.all(() => true, 'owner', true).length, 0, 'put-away item leaves active /live/all');
  const doneShelf = f.live.done(() => true, 'owner', {});
  assert.equal(doneShelf.total, 1);
  assert.equal(doneShelf.items[0].id, made.id);
  assert.equal(doneShelf.items[0].putAway.reason, 'put_away');

  // Bring back returns it to Live without losing anything.
  const back = f.live.bringBack('alpha', { id: made.id }, { name: 'owner' }).item;
  assert.equal(back.putAway, null);
  assert.equal(f.live.done(() => true, 'owner', {}).total, 0);
  assert.equal(f.live.all(() => true, 'owner', true).length, 1);

  // Approving puts away automatically when autoPutAway is true, and stays in Live when autoPutAway is false.
  const yes = f.live.mark('alpha', { id: made.id, mark: 'approved' }, { name: 'owner' }).item;
  assert.equal(yes.putAway.reason, 'approved');
  assert.equal(yes.putAway.by, 'owner');
  // New file after yes keeps it approved AND put away.
  f.upload(row, 'p2');
  const afterFile = f.live.view(row);
  assert.equal(afterFile.mark, 'approved');
  assert.equal(afterFile.putAway.reason, 'approved');
  assert.equal(afterFile.newSinceApproval, 1);
  // Explicit waits with reason brings it back to Live.
  const reAsked = f.live.mark('alpha', { id: made.id, mark: 'waits', reason: 'Updated pass' }, { name: 'maker:alpha' }).item;
  assert.equal(reAsked.putAway, null);
  assert.equal(reAsked.mark, 'waits');

  // With autoPutAway off, approving does not put away automatically.
  f.live.setSettings({ autoPutAway: false });
  const yesOpen = f.live.mark('alpha', { id: made.id, mark: 'approved' }, { name: 'owner' }).item;
  assert.equal(yesOpen.mark, 'approved');
  assert.equal(yesOpen.putAway, null);

  // All 5 reasons are accepted; invalid reasons are rejected.
  for (const reason of ['approved', 'chat', 'put_away', 'newer_round', 'card_done']) {
    const res = f.live.putAway('alpha', { id: made.id, reason }, { name: 'owner' }).item;
    assert.equal(res.putAway.reason, reason);
  }
  assert.throws(() => f.live.putAway('alpha', { id: made.id, reason: 'bogus' }, { name: 'owner' }), /invalid/i);

  downgradeLiveState(f.state);
  assert.equal(f.state.liveItems[0].putAway, undefined);
});

test('HTTP /live/put-away and /live/bring-back enforce person, orchestrator and unasked-own-agent rights', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-http2-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce',
    RELAY_BOOTSTRAP_TOKEN: 'tidy-test-2', RELAY_PUBLIC_PORT: String(publicPort) };
  const hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data, pub = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch((pub ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'tidy-test-2' })).status, 200);
  const enroll = async (name, project, role, kind = 'agent') => {
    const inv = await req(owner, '/invite', { scopes: [{ project, role }] });
    const k = generate();
    assert.equal((await req(k, '/enroll', { name, kind, token: inv.token })).status, 200);
    return k;
  };
  const maker = await enroll('maker:alpha', 'alpha', 'write');
  const sibling = await enroll('sibling:alpha', 'alpha', 'write');
  const orch = await enroll('coordinator:alpha', 'alpha', 'write');
  assert.equal((await req(orch, '/register', { session: 'coordinator:alpha', project: 'alpha', kind: 'orch' })).status, 200);
  const phone = await enroll('phone', 'alpha', 'read', 'human');
  const outsider = await enroll('maker:beta', 'beta', 'write');

  const unasked = (await req(maker, '/live/item', { project: 'alpha', title: 'Unasked', kind: 'media', state: 'done' })).item.id;
  const waiting = (await req(maker, '/live/item', { project: 'alpha', title: 'Waiting', kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: waiting, mark: 'waits' })).status, 200);

  // Sibling agent cannot put away maker's unasked item.
  assert.equal((await req(sibling, '/live/put-away', { project: 'alpha', id: unasked })).status, 403);
  // Maker CAN put away their own unasked item, and bring it back.
  assert.equal((await req(maker, '/live/put-away', { project: 'alpha', id: unasked })).status, 200);
  assert.equal((await req(maker, '/live/bring-back', { project: 'alpha', id: unasked })).status, 200);
  // Maker CANNOT put away a waiting item (someone was asked about it).
  assert.equal((await req(maker, '/live/put-away', { project: 'alpha', id: waiting })).status, 403);
  // Orchestrator CAN put away a waiting item in its project, and bring it back.
  assert.equal((await req(orch, '/live/put-away', { project: 'alpha', id: waiting })).status, 200);
  assert.equal((await req(maker, '/live/bring-back', { project: 'alpha', id: waiting })).status, 403, 'maker cannot undo orchestrator put-away');
  assert.equal((await req(orch, '/live/bring-back', { project: 'alpha', id: waiting })).status, 200);
  // Phone (person with read scope on public port) CAN put away and read /live/done and bring back.
  const putByPhone = await req(phone, '/live/put-away', { project: 'alpha', id: waiting }, true);
  assert.equal(putByPhone.status, 200);
  assert.equal(putByPhone.item.putAway.reason, 'put_away');
  const shelf = await req(phone, '/live/done', undefined, true);
  assert.equal(shelf.status, 200);
  assert.equal(shelf.total, 1);
  assert.equal(shelf.items[0].id, waiting);
  // Outsider cannot see alpha's done shelf.
  const betaShelf = await req(outsider, '/live/done');
  assert.equal(betaShelf.status, 200);
  assert.equal(betaShelf.total, 0);
  assert.equal((await req(phone, '/live/bring-back', { project: 'alpha', id: waiting }, true)).status, 200);
});

test('chat answer settles waiting item via answered action, /session/prompt, /session/chat and /send', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-http3-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce',
    RELAY_BOOTSTRAP_TOKEN: 'tidy-test-3', RELAY_PUBLIC_PORT: String(publicPort) };
  const hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data, pub = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch((pub ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'tidy-test-3' })).status, 200);
  const enroll = async (name, project, role, kind = 'agent') => {
    const inv = await req(owner, '/invite', { scopes: [{ project, role }] });
    const k = generate();
    assert.equal((await req(k, '/enroll', { name, kind, token: inv.token })).status, 200);
    return k;
  };
  const maker = await enroll('maker:alpha', 'alpha', 'write');
  const orch = await enroll('coordinator:alpha', 'alpha', 'write');
  assert.equal((await req(orch, '/register', { session: 'coordinator:alpha', project: 'alpha', kind: 'orch' })).status, 200);

  // 1. Orchestrator records an answer via /live/answered; maker cannot.
  const a = (await req(maker, '/live/item', { project: 'alpha', title: 'Voice room welcome screen', kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: a, mark: 'waits' })).status, 200);
  assert.equal((await req(maker, '/live/answered', { project: 'alpha', id: a, text: 'Looks good' })).status, 403);
  const rec = await req(orch, '/live/answered', { project: 'alpha', id: a, text: 'Looks good — keep the soft glow around the button.' });
  assert.equal(rec.status, 200);
  assert.equal(rec.item.mark, null);
  assert.equal(rec.item.chatAnswer.text, 'Looks good — keep the soft glow around the button.');
  assert.ok(rec.item.chatAnswer.at > 0);
  assert.equal(rec.item.putAway.reason, 'chat');

  // 2. Person writes "Looks good: <title>" via POST /session/prompt.
  const b = (await req(maker, '/live/item', { project: 'alpha', title: 'Opening scene, cut 3', kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: b, mark: 'waits' })).status, 200);
  await new Promise(r => setTimeout(r, 5));
  assert.equal((await req(owner, '/session/prompt', { project: 'alpha', text: 'Looks good: Opening scene, cut 3!' })).status, 200);
  const bAfter = (await req(owner, `/live/item?project=alpha&id=${b}`)).item;
  assert.equal(bAfter.putAway.reason, 'chat');
  assert.match(bAfter.chatAnswer.text, /Opening scene, cut 3/);

  // 3. Mirrored chat (/session/chat) NEVER settles anything; typed lines settle at send time (/live/chat-sent, /session/prompt, /send).
  const c = (await req(maker, '/live/item', { project: 'alpha', title: 'Light mode contrast', kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: c, mark: 'waits' })).status, 200);
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'sess-1', total: 1,
    turns: [{ idx: 0, role: 'user', user_authored: true, ts: Date.now() + 10, blocks: [{ kind: 'text', text: 'Looks good: Light mode contrast' }] }],
  })).status, 200);
  const cTranscript = (await req(owner, `/live/item?project=alpha&id=${c}`)).item;
  assert.equal(cTranscript.mark, 'waits', '/session/chat must never settle anything');
  assert.equal(cTranscript.putAway, null);
  await new Promise(r => setTimeout(r, 10));
  assert.equal((await req(owner, '/live/chat-sent', { project: 'alpha', text: 'Looks good: Light mode contrast', requestId: 'req-c1' })).status, 200);
  const cAfter = (await req(owner, `/live/item?project=alpha&id=${c}`)).item;
  assert.equal(cAfter.putAway.reason, 'chat');
  assert.equal(cAfter.chatAnswer.text, 'Looks good: Light mode contrast');

  // 4. Button approval followed by chat "Looks good: <title>" keeps reason "approved" (does not overwrite with chat).
  const d = (await req(maker, '/live/item', { project: 'alpha', title: 'Footer layout', kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(owner, '/live/mark', { project: 'alpha', id: d, mark: 'approved' })).status, 200);
  assert.equal((await req(owner, '/session/prompt', { project: 'alpha', text: 'Looks good: Footer layout' })).status, 200);
  const dAfter = (await req(owner, `/live/item?project=alpha&id=${d}`)).item;
  assert.equal(dAfter.putAway.reason, 'approved');
  assert.equal(dAfter.chatAnswer, null);

  // 5. CLI / live client supports answered action.
  const calls = [];
  const client = createLiveClient({
    project: 'alpha', session: 'coordinator:alpha',
    request: async (method, path, body) => { calls.push({ method, path, body }); return path === '/live/settings' ? { enabled: true } : { ok: true }; },
  });
  await client.run({ action: 'answered', id: a, value: 'Looks good in chat' });
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/live/answered', body: { id: a, text: 'Looks good in chat', project: 'alpha', by: 'coordinator:alpha' } });
});

test('closing a card or starting a newer round puts the older Live item on the shelf automatically', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-http4-'));
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'tidy-test-4' };
  const hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch(hub.base + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'tidy-test-4' })).status, 200);
  const inv = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'write' }] });
  const maker = generate();
  assert.equal((await req(maker, '/enroll', { name: 'maker:alpha', kind: 'agent', token: inv.token })).status, 200);

  // 1. Newer round (replaces) waits until the new round is finished with >=1 file and waits or is seen.
  const round1 = (await req(maker, '/live/item', { project: 'alpha', title: 'Title card, draft 1', kind: 'media', state: 'done' })).item.id;
  const round2 = await req(maker, '/live/item', { project: 'alpha', title: 'Title card, draft 2', kind: 'media', replaces: round1 });
  assert.equal(round2.status, 200);
  assert.equal(round2.item.replaces, round1);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${round1}`)).item.putAway, null, 'running replacement with no files must not shelve prior');
  const chunk = png.toString('base64');
  assert.equal((await req(maker, '/live/file', { project: 'alpha', id: round2.item.id, upload: 'u-r2', name: 'r2.png', size: png.length, sha256: digest(png), offset: 0, data: chunk })).status, 200);
  assert.equal((await req(maker, '/live/item', { project: 'alpha', id: round2.item.id, state: 'done' })).status, 200);
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: round2.item.id, mark: 'waits' })).status, 200);
  const round1After = (await req(owner, `/live/item?project=alpha&id=${round1}`)).item;
  assert.equal(round1After.replacedBy, round2.item.id);
  assert.equal(round1After.putAway.reason, 'newer_round');
  assert.equal(round1After.putAway.detail, 'Title card, draft 2');

  // 2. Closing a card puts linked finished Live items (by explicit card field OR #id in title) on the shelf.
  const card = await req(owner, '/task', { project: 'alpha', title: 'Fix player controls', drill: 'Check controls' });
  assert.equal(card.status, 200);
  const cardId = card.task.id;
  const byField = (await req(maker, '/live/item', { project: 'alpha', title: 'Player controls', kind: 'media', state: 'done', card: cardId })).item.id;
  const byTitle = (await req(maker, '/live/item', { project: 'alpha', title: `Controls dark check (#${cardId})`, kind: 'media', state: 'done' })).item.id;
  const stillRunning = (await req(maker, '/live/item', { project: 'alpha', title: `Render (#${cardId})`, kind: 'job', state: 'running' })).item.id;
  const unrelated = (await req(maker, '/live/item', { project: 'alpha', title: 'Unrelated screen', kind: 'media', state: 'done' })).item.id;

  assert.equal((await req(owner, '/task/update', { id: cardId, status: 'done', note: 'Drill: verified controls' })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${byField}`)).item.putAway.reason, 'card_done');
  assert.equal((await req(owner, `/live/item?project=alpha&id=${byTitle}`)).item.putAway.reason, 'card_done');
  assert.equal((await req(owner, `/live/item?project=alpha&id=${stillRunning}`)).item.putAway, null, 'running item is not shelved while running');
  assert.equal((await req(owner, `/live/item?project=alpha&id=${unrelated}`)).item.putAway, null);

  // 3. With autoPutAway off, newer round and done card record links without shelving immediately.
  assert.equal((await req(owner, '/live/settings', { autoPutAway: false })).status, 200);
  const r3 = (await req(maker, '/live/item', { project: 'alpha', title: 'Draft 3', kind: 'media', state: 'done' })).item.id;
  const r4 = (await req(maker, '/live/item', { project: 'alpha', title: 'Draft 4', kind: 'media', replaces: r3 })).item.id;
  const r3After = (await req(owner, `/live/item?project=alpha&id=${r3}`)).item;
  assert.equal(r3After.replacedBy, r4);
  assert.equal(r3After.putAway, null);

  // 4. CLI parses --card and --replaces.
  assert.deepEqual(parseLiveArgs(['start', 'Cut 2', '--card', '42', '--replaces', 'old-id']),
    { action: 'start', value: 'Cut 2', card: 42, replaces: 'old-id' });
});

test('cross-project Tidy up previews with reasons, honors Keep, applies in one call, respects read scope, and supports undo', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-http5-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce',
    RELAY_BOOTSTRAP_TOKEN: 'tidy-test-5', RELAY_PUBLIC_PORT: String(publicPort) };
  const hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data, pub = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch((pub ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'tidy-test-5' })).status, 200);
  const enroll = async (name, scopes, kind = 'agent') => {
    const inv = await req(owner, '/invite', { scopes });
    const k = generate();
    assert.equal((await req(k, '/enroll', { name, kind, token: inv.token })).status, 200);
    return k;
  };
  const makerA = await enroll('maker:alpha', [{ project: 'alpha', role: 'write' }]);
  const makerB = await enroll('maker:beta', [{ project: 'beta', role: 'write' }]);
  const phoneAlphaOnly = await enroll('phone-a', [{ project: 'alpha', role: 'read' }], 'human');
  const phoneBoth = await enroll('phone-all', [{ project: 'alpha', role: 'read' }, { project: 'beta', role: 'read' }], 'human');

  // Turn autoPutAway off so settled items accumulate for Tidy up to clean across projects.
  assert.equal((await req(owner, '/live/settings', { autoPutAway: false })).status, 200);

  // Project alpha: one approved, one card_done, one active waiting (should NOT be tidied).
  const aYes = (await req(makerA, '/live/item', { project: 'alpha', title: 'Alpha approved', kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(phoneBoth, '/live/mark', { project: 'alpha', id: aYes, mark: 'approved' }, true)).status, 200);
  const card = (await req(owner, '/task', { project: 'alpha', title: 'Done work', drill: 'checked' })).task.id;
  const aCard = (await req(makerA, '/live/item', { project: 'alpha', title: `Card shot (#${card})`, kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(owner, '/task/update', { id: card, status: 'done', note: 'Drill: done' })).status, 200);
  const aWaiting = (await req(makerA, '/live/item', { project: 'alpha', title: 'Still waiting', kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(makerA, '/live/mark', { project: 'alpha', id: aWaiting, mark: 'waits' })).status, 200);

  // Project beta: one replaced by a finished waiting newer round with a file, one answered in chat.
  const bOld = (await req(makerB, '/live/item', { project: 'beta', title: 'Cut 1', kind: 'media', state: 'done' })).item.id;
  const bNew = (await req(makerB, '/live/item', { project: 'beta', title: 'Cut 2', kind: 'media', replaces: bOld })).item.id;
  assert.equal((await req(makerB, '/live/file', { project: 'beta', id: bNew, upload: 'u-bnew', name: 'cut2.png', size: png.length, sha256: digest(png), offset: 0, data: png.toString('base64') })).status, 200);
  assert.equal((await req(makerB, '/live/item', { project: 'beta', id: bNew, state: 'done' })).status, 200);
  assert.equal((await req(makerB, '/live/mark', { project: 'beta', id: bNew, mark: 'waits' })).status, 200);
  const bChat = (await req(makerB, '/live/item', { project: 'beta', title: 'Chat screen', kind: 'media', state: 'done' })).item.id;
  assert.equal((await req(owner, '/live/answered', { project: 'beta', id: bChat, text: 'Looks good in chat' })).status, 200);

  // Preview respects project read scope.
  const previewAlpha = await req(phoneAlphaOnly, '/live/tidy', undefined, true);
  assert.equal(previewAlpha.status, 200);
  assert.equal(previewAlpha.total, 2);
  assert.equal(previewAlpha.projects, 1);
  assert.deepEqual(previewAlpha.items.map(i => [i.id, i.reason]).sort(), [[aCard, 'card_done'], [aYes, 'approved']].sort());

  const previewAll = await req(phoneBoth, '/live/tidy', undefined, true);
  assert.equal(previewAll.status, 200);
  assert.equal(previewAll.total, 4);
  assert.equal(previewAll.projects, 2);
  assert.deepEqual(new Map(previewAll.items.map(i => [i.id, i.reason])), new Map([
    [aYes, 'approved'], [aCard, 'card_done'], [bOld, 'newer_round'], [bChat, 'chat'],
  ]));

  // Agents cannot apply Tidy up.
  assert.equal((await req(makerA, '/live/tidy', {})).status, 403);

  // Person applies Tidy up across all readable projects while keeping bOld!
  const applied = await req(phoneBoth, '/live/tidy', { keep: [{ project: 'beta', id: bOld }] }, true);
  assert.equal(applied.status, 200);
  assert.equal(applied.count, 3);
  assert.ok(applied.batchId);

  // Kept item stays in Live; the other 3 are put away with their reasons; waiting item untouched.
  assert.equal((await req(owner, `/live/item?project=beta&id=${bOld}`)).item.putAway, null);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${aWaiting}`)).item.putAway, null);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${aYes}`)).item.putAway.reason, 'approved');
  assert.equal((await req(owner, `/live/item?project=alpha&id=${aCard}`)).item.putAway.reason, 'card_done');
  assert.equal((await req(owner, `/live/item?project=beta&id=${bChat}`)).item.putAway.reason, 'chat');

  // Preview now shows only the kept item.
  const afterApply = await req(phoneBoth, '/live/tidy', undefined, true);
  assert.equal(afterApply.total, 1);
  assert.equal(afterApply.items[0].id, bOld);

  // Undo brings all 3 back in one call; repeating undo is idempotent (count 0).
  const undone = await req(phoneBoth, '/live/tidy/undo', { batchId: applied.batchId }, true);
  assert.equal(undone.status, 200);
  assert.equal(undone.count, 3);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${aYes}`)).item.putAway, null);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${aCard}`)).item.putAway, null);
  assert.equal((await req(owner, `/live/item?project=beta&id=${bChat}`)).item.putAway, null);
  const undoneAgain = await req(phoneBoth, '/live/tidy/undo', { batchId: applied.batchId }, true);
  assert.equal(undoneAgain.status, 200);
  assert.equal(undoneAgain.count, 0);
});

test('library counts and default active shelf exclude putAway items across pagination (6, 9+2, 40)', t => {
  const f = unitFixture(); t.after(f.close);
  // 9 active waiting + 2 more waiting on Done, plus 6 unmarked in Films and 40 unmarked in Screens.
  const waitingIds = [];
  for (let i = 0; i < 11; i++) {
    f.advance(100);
    const id = f.live.update('alpha', { title: `Wait ${i}`, kind: 'media', state: 'done', group: 'Pictures' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
    f.live.mark('alpha', { id, mark: 'waits' }, { name: 'maker:alpha' });
    waitingIds.push(id);
  }
  for (const id of waitingIds.slice(0, 2)) {
    f.live.putAway('alpha', { id, reason: 'put_away' }, { name: 'owner' });
  }
  for (let i = 0; i < 6; i++) {
    f.advance(100);
    f.live.update('alpha', { title: `Film ${i}`, kind: 'media', state: 'done', group: 'Films' }, { name: 'maker:alpha', key: 'maker-key' });
  }
  for (let i = 0; i < 40; i++) {
    f.advance(100);
    f.live.update('alpha', { title: `Screen ${i}`, kind: 'media', state: 'done', group: 'Screens' }, { name: 'maker:alpha', key: 'maker-key' });
  }
  // 6 running items in Now + 60 more Pictures so library spans > 1 page (LIBRARY_PAGE = 100).
  for (let i = 0; i < 6; i++) {
    f.advance(100);
    f.live.update('alpha', { title: `Run ${i}`, kind: 'job', state: 'running', group: 'Other' }, { name: 'maker:alpha', key: 'maker-key' });
  }
  for (let i = 0; i < 60; i++) {
    f.advance(100);
    f.live.update('alpha', { title: `Pic ${i}`, kind: 'media', state: 'done', group: 'Pictures' }, { name: 'maker:alpha', key: 'maker-key' });
  }

  const page1 = f.live.library('alpha');
  assert.equal(page1.counts.marks.waits, 9, 'waits count excludes the 2 waiting items on Done');
  assert.equal(page1.counts.groups.App, 109, 'App count excludes the 2 on Done; Pictures and Screens answer as App since #19385');
  assert.equal(page1.counts.groups.Films, 6);
  assert.equal(page1.counts.groups.Screens, undefined, 'Screens merged into App since #19385, counted there');
  assert.equal(page1.counts.putAway, 2);
  assert.equal(page1.total, 121, 'total excludes putAway items');
  assert.equal(page1.pages, 2);
  assert.equal(page1.items.length, 100);
  assert.ok(page1.items.every(i => !i.putAway), 'default active shelf returns no putAway items');
  assert.equal(page1.now.length, 6);

  const waitsFiltered = f.live.library('alpha', { mark: 'waits' });
  assert.equal(waitsFiltered.total, 9);
  assert.equal(waitsFiltered.items.length, 9);
  assert.ok(waitsFiltered.items.every(i => !i.putAway));

  const allShelf = f.live.library('alpha', { shelf: 'all', mark: 'waits' });
  assert.equal(allShelf.total, 11);

  const doneFirstPage = f.live.done(() => true, 'owner', { limit: 1 });
  assert.equal(doneFirstPage.items.length, 1);
  assert.equal(doneFirstPage.total, 2, 'done total is true hub count even when limit returns first page');
});

test('Find 5: old chat lines, timeless lines, replays after restart/second Mac, bring-back and unanswered card_done never auto-shelf', { timeout: 30000 }, async t => {
  const f = unitFixture(); t.after(f.close);
  // 1. Item created at T0, approved at T1, asked again with reason at T2.
  const made = f.live.update('alpha', { title: 'Timetable page', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item;
  const createdAt = made.startedAt;
  f.advance(60_000);
  const yesAt = createdAt + 60_000;
  f.live.mark('alpha', { id: made.id, mark: 'approved' }, { name: 'owner' });
  f.advance(60_000);
  f.live.mark('alpha', { id: made.id, mark: 'waits', reason: 'Updated train times' }, { name: 'maker:alpha' });
  f.advance(480_000); // 12:11

  // Replaying the 12:02 chat line MUST NOT settle the 12:03 ask.
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Timetable page', { by: 'owner', at: yesAt }), []);
  let row = f.live.view(f.live.lookup('alpha', made.id));
  assert.equal(row.mark, 'waits');
  assert.equal(row.putAway, null);

  // A line without a time settles nothing.
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Timetable page', { by: 'owner' }), []);
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Timetable page', { by: 'owner', at: 0 }), []);
  assert.equal(f.live.view(f.live.lookup('alpha', made.id)).putAway, null);

  // A line older than the item itself settles nothing.
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Timetable page', { by: 'owner', at: createdAt - 1000 }), []);
  assert.equal(f.live.view(f.live.lookup('alpha', made.id)).putAway, null);

  // A genuinely newer line settles it ONCE, and replaying that exact line (even after Bring back) never acts again.
  f.advance(5000);
  const freshAt = createdAt + 605_000;
  const settled = f.live.settleFromChat('alpha', 'Looks good: Timetable page', { by: 'owner', at: freshAt });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].putAway.reason, 'chat');

  // Bring back by hand: stays back even if the old line replays or item gets updated.
  f.advance(5000);
  const back = f.live.bringBack('alpha', { id: made.id }).item;
  assert.equal(back.putAway, null);
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Timetable page', { by: 'owner', at: freshAt }), []);
  f.live.update('alpha', { id: made.id, note: 'Checked again' }, { name: 'maker:alpha', key: 'maker-key' });
  assert.equal(f.live.view(f.live.lookup('alpha', made.id)).putAway, null, 'brought-back item stays back across updates');

  // Unanswered waiting item linked to a card does NOT leave Live when the card closes, and is not offered in Tidy up.
  const waitingCard = { id: 77, project: 'alpha', title: 'Wait card', status: 'done', updated: createdAt + 620_000 };
  f.state.tasks.push(waitingCard);
  const waitingItem = f.live.update('alpha', { title: 'Waiting shot (#77)', kind: 'media', state: 'done', card: 77 }, { name: 'maker:alpha', key: 'maker-key' }).item;
  f.live.mark('alpha', { id: waitingItem.id, mark: 'waits' }, { name: 'maker:alpha' });
  assert.deepEqual(f.live.onCardDone(waitingCard), [], 'onCardDone must not auto-shelf an unanswered waiting item');
  assert.equal(f.live.view(f.live.lookup('alpha', waitingItem.id)).putAway, null);
  assert.ok(!f.live.tidyPreview(() => true).items.some(i => i.id === waitingItem.id), 'Tidy up must not offer a waiting item');

  // HTTP restart + second-Mac chat replay test (JSON store).
  const dir = mkdtempSync(join(scratch, 'live-tidy-find5-'));
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'find5-test' };
  let hub = await startTestHub({ dir, env });
  t.after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch(hub.base + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'find5-test' })).status, 200);
  const inv = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'write' }] });
  const maker = generate();
  assert.equal((await req(maker, '/enroll', { name: 'maker:alpha', kind: 'agent', token: inv.token })).status, 200);

  const item = (await req(maker, '/live/item', { project: 'alpha', title: 'Schedule board', kind: 'media', state: 'done' })).item;
  const tApprove = Date.now() + 50;
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(owner, '/live/mark', { project: 'alpha', id: item.id, mark: 'approved' })).status, 200);
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: item.id, mark: 'waits', reason: 'New timetable layout' })).status, 200);
  const afterAsk = (await req(owner, `/live/item?project=alpha&id=${item.id}`)).item;

  // Restart hub; second Mac pushes full chat containing the old approval line (before afterAsk.markAt) and a timeless line.
  await hub.stop();
  hub = await startTestHub({ dir, env });
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'mac-two', host: 'studio-mac-2', total: 2,
    turns: [
      { idx: 0, role: 'user', user_authored: true, ts: Math.min(tApprove, afterAsk.markAt - 10), blocks: [{ kind: 'text', text: 'Looks good: Schedule board' }] },
      { idx: 1, role: 'user', user_authored: true, blocks: [{ kind: 'text', text: 'Looks good: Schedule board' }] },
    ],
  })).status, 200);
  const afterReplay = (await req(owner, `/live/item?project=alpha&id=${item.id}`)).item;
  assert.equal(afterReplay.mark, 'waits', 'old/timeless chat replay after restart must not settle re-asked item');
  assert.equal(afterReplay.putAway, null);

  // Settle at send time (/live/chat-sent), bring back, restart hub, and replay full chat from second Mac: /session/chat settles nothing.
  const newerTs = Date.now() + 200;
  assert.equal((await req(owner, '/live/chat-sent', { project: 'alpha', text: 'Looks good: Schedule board', requestId: 'req-sched-1' })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${item.id}`)).item.putAway.reason, 'chat');
  assert.equal((await req(owner, '/live/bring-back', { project: 'alpha', id: item.id })).status, 200);
  await hub.stop();
  hub = await startTestHub({ dir, env });
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'mac-two', host: 'studio-mac-2', total: 3,
    turns: [{ idx: 2, role: 'user', user_authored: true, ts: newerTs, blocks: [{ kind: 'text', text: 'Looks good: Schedule board' }] }],
  })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${item.id}`)).item.putAway, null, 'replayed line after restart from second Mac must not re-shelf');
});

test('Find 2: exact title only, settled exact title never falls through to prefix, and retry with same requestId counts once', t => {
  const f = unitFixture(); t.after(f.close);
  const logoShort = f.live.update('alpha', { title: 'Logo sketch', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  const logoLong = f.live.update('alpha', { title: 'Logo sketch, first round', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  f.live.mark('alpha', { id: logoShort, mark: 'waits' }, { name: 'maker:alpha' });
  f.live.mark('alpha', { id: logoLong, mark: 'waits' }, { name: 'maker:alpha' });
  f.advance(5000);

  // 1. Exact title of an already-settled item must do nothing (never fall through to prefix).
  f.live.mark('alpha', { id: logoLong, mark: 'approved' }, { name: 'owner' });
  f.advance(1000);
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Logo sketch, first round', { by: 'owner', at: 1_007_000 }), []);
  assert.equal(f.live.view(f.live.lookup('alpha', logoShort)).mark, 'waits');
  assert.equal(f.live.view(f.live.lookup('alpha', logoShort)).putAway, null);

  // 2. Typed "Looks good: Harbor map, large": exact title wins even when shorter "Harbor map" waits.
  const harborShort = f.live.update('alpha', { title: 'Harbor map', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  const harborLong = f.live.update('alpha', { title: 'Harbor map, large', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  f.live.mark('alpha', { id: harborShort, mark: 'waits' }, { name: 'maker:alpha' });
  f.advance(5000);
  const hit = f.live.settleFromChat('alpha', 'Looks good: Harbor map, large', { by: 'owner', at: 1_012_000, requestId: 'req-h1' });
  assert.equal(hit.length, 1);
  assert.equal(hit[0].id, harborLong);
  assert.equal(f.live.view(f.live.lookup('alpha', harborShort)).mark, 'waits');

  // 3. Retry with the SAME requestId counts once (even after re-ask), while a fresh requestId settles again.
  f.advance(1000);
  f.live.mark('alpha', { id: harborLong, mark: 'waits', reason: 'Updated coast' }, { name: 'maker:alpha' });
  f.advance(1000);
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Harbor map, large', { by: 'owner', at: 1_014_000, requestId: 'req-h1' }), []);
  assert.equal(f.live.view(f.live.lookup('alpha', harborLong)).mark, 'waits', 'retried requestId must not settle again');
  const hit2 = f.live.settleFromChat('alpha', 'Looks good: Harbor map, large', { by: 'owner', at: 1_015_000, requestId: 'req-h2' });
  assert.equal(hit2.length, 1);
});

test('Find 4: asking again after a chat answer clears chatAnswer and putAway, shows reason, and stays out of Tidy up', t => {
  const f = unitFixture(); t.after(f.close);
  const ferry = f.live.update('alpha', { title: 'Ferry poster', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  f.live.mark('alpha', { id: ferry, mark: 'waits' }, { name: 'maker:alpha' });
  f.advance(5000);
  const settled = f.live.settleFromChat('alpha', 'Looks good: Ferry poster', { by: 'owner', at: 1_005_000 });
  assert.equal(settled.length, 1);
  assert.equal(settled[0].putAway.reason, 'chat');
  assert.ok(settled[0].chatAnswer);

  // Maker asks again with a reason: chatAnswer and putAway must be cleared.
  f.advance(5000);
  const reAsked = f.live.mark('alpha', { id: ferry, mark: 'waits', reason: 'The sea is darker now, is that better?' }, { name: 'maker:alpha' }).item;
  assert.equal(reAsked.mark, 'waits');
  assert.equal(reAsked.waitReason, 'The sea is darker now, is that better?');
  assert.equal(reAsked.putAway, null);
  assert.equal(reAsked.chatAnswer, null, 'a new ask must clear chatAnswer');
  assert.ok(!f.live.tidyPreview(() => true).items.some(i => i.id === ferry), 'Tidy up must not offer a re-asked item');
});

test('Find 3: tidyPreview supplies a preview image and file count even for part-only items', t => {
  const f = unitFixture(); t.after(f.close);
  f.live.setSettings({ autoPutAway: false });
  const board = f.live.update('alpha', { title: 'Part-only screens', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  const row = f.live.lookup('alpha', board);
  const part = f.upload(row, 'p-only', png, { role: 'part' }).entry;
  f.live.mark('alpha', { id: board, mark: 'approved' }, { name: 'owner' });

  const preview = f.live.tidyPreview(() => true);
  const hit = preview.items.find(i => i.id === board);
  assert.ok(hit);
  assert.equal(hit.files, 1, 'tidyPreview reports file count');
  assert.equal(hit.current?.id, part.id, 'tidyPreview falls back to newest part entry when there is no version entry');
});

pgTest('Find 5 (Postgres): liveChatSettled and bring-back survive hub restart in Postgres', async t => {
  const c = await postgresConnection();
  const url = c.connectionString || `postgres://${c.user}@localhost:${c.port}/${c.database}?host=${encodeURIComponent(c.host)}`;
  const dir = mkdtempSync(join(scratch, 'live-tidy-find5-pg-'));
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'pg', RELAY_DATABASE_URL: url,
    RELAY_ORG_ID: `live-tidy-pg-${process.pid}-${Date.now()}`, RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'find5-pg' };
  let hub = await startTestHub({ dir, env });
  t.after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch(hub.base + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'find5-pg' })).status, 200);
  const inv = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'write' }] });
  const maker = generate();
  assert.equal((await req(maker, '/enroll', { name: 'maker:alpha', kind: 'agent', token: inv.token })).status, 200);

  const item = (await req(maker, '/live/item', { project: 'alpha', title: 'PG Timetable', kind: 'media', state: 'done' })).item;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: item.id, mark: 'waits' })).status, 200);
  await new Promise(r => setTimeout(r, 10));
  assert.equal((await req(owner, '/live/chat-sent', { project: 'alpha', text: 'Looks good: PG Timetable', requestId: 'pg-1' })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${item.id}`)).item.putAway.reason, 'chat');
  assert.equal((await req(owner, '/live/bring-back', { project: 'alpha', id: item.id })).status, 200);

  await hub.stop();
  hub = await startTestHub({ dir, env });
  const lineTs = Date.now() + 50;
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'mac-2', host: 'studio-mac-2', total: 1,
    turns: [{ idx: 0, role: 'user', user_authored: true, ts: lineTs, blocks: [{ kind: 'text', text: 'Looks good: PG Timetable' }] }],
  })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${item.id}`)).item.putAway, null);
});

test('new version on a manually put-away item counts newSincePutAway, sets done().hasNew, stays in Done, and downgrades cleanly', t => {
  const f = unitFixture(); t.after(f.close);
  const made = f.live.update('alpha', { title: 'Poster draft', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item;
  const row = f.live.lookup('alpha', made.id);
  f.upload(row, 'v1', png, { name: 'v1.png' });
  f.advance(5000);

  // Person puts it away by hand.
  const shelved = f.live.putAway('alpha', { id: made.id, reason: 'put_away' }, { name: 'owner' }).item;
  assert.equal(shelved.putAway.reason, 'put_away');
  assert.equal(shelved.newSincePutAway, 0);
  assert.equal(f.live.done(() => true, 'owner').hasNew, false);

  // Maker uploads a newer version without asking again: item stays in Done and counts newSincePutAway.
  f.advance(5000);
  f.upload(row, 'v2', png, { name: 'v2.png', changed: 'Brighter border' });
  const after = f.live.view(row);
  assert.equal(after.putAway.reason, 'put_away', 'item stays in Done');
  assert.equal(after.mark, null, 'item does not mark itself waits');
  assert.equal(after.newSincePutAway, 1);
  assert.equal(after.newSinceApproval, 0);

  // Even when /live/done returns page 1 without the item, hasNew is true.
  const other = f.live.update('alpha', { title: 'Newer done', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item;
  f.advance(5000);
  f.live.putAway('alpha', { id: other.id, reason: 'put_away' }, { name: 'owner' });
  const page1 = f.live.done(() => true, 'owner', { limit: 1 });
  assert.equal(page1.items.length, 1);
  assert.equal(page1.items[0].id, other.id);
  assert.equal(page1.hasNew, true, 'done().hasNew stays true even when updated item is beyond page 1');

  // Downgrade strips _afterPutAway cleanly.
  const snapshot = structuredClone(f.state);
  downgradeLiveState(snapshot);
  assert.ok(snapshot.liveItems.every(it => (it.entries || []).every(e => !('_afterPutAway' in e))));

  // Bringing it back clears newSincePutAway and done().hasNew.
  const back = f.live.bringBack('alpha', { id: made.id }).item;
  assert.equal(back.putAway, null);
  assert.equal(back.newSincePutAway, 0);
  assert.equal(f.live.done(() => true, 'owner').hasNew, false);
});

test('Bring back holds over HTTP after the maker writes a note', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-bringback-note-'));
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'bb-note-test' };
  const hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch(hub.base + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'bb-note-test' })).status, 200);
  const inv = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'write' }] });
  const maker = generate();
  assert.equal((await req(maker, '/enroll', { name: 'maker:alpha', kind: 'agent', token: inv.token })).status, 200);

  // Approved item auto-shelved, brought back by person, then maker writes a note -> MUST stay in Live.
  const item = (await req(maker, '/live/item', { project: 'alpha', title: 'Cover art', kind: 'media', state: 'done' })).item;
  assert.equal((await req(owner, '/live/mark', { project: 'alpha', id: item.id, mark: 'approved' })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${item.id}`)).item.putAway.reason, 'approved');
  assert.equal((await req(owner, '/live/bring-back', { project: 'alpha', id: item.id })).status, 200);

  const afterNote = await req(maker, '/live/item', { project: 'alpha', id: item.id, note: 'Maker wrote a follow-up note' });
  assert.equal(afterNote.status, 200);
  assert.equal(afterNote.item.note, 'Maker wrote a follow-up note');
  assert.equal(afterNote.item.putAway, null, 'Bring back must hold after maker writes a note');
});

test('Queued yes never answers the NEXT question: button press, app typed, phone typed, hub restart, and terminal order (JSON)', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-queue-json-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce',
    RELAY_BOOTSTRAP_TOKEN: 'queue-json-test', RELAY_PUBLIC_PORT: String(publicPort) };
  let hub = await startTestHub({ dir, env });
  t.after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data, pub = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch((pub ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'queue-json-test' })).status, 200);
  const invMaker = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'write' }] });
  const maker = generate();
  assert.equal((await req(maker, '/enroll', { name: 'maker:alpha', kind: 'agent', token: invMaker.token })).status, 200);
  const invPhone = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'approver' }] });
  const phone = generate();
  assert.equal((await req(phone, '/enroll', { name: 'phone', kind: 'human', token: invPhone.token })).status, 200);

  // 1. PRESS BUTTON + QUEUE: approve Bus stop (button), agent adds picture & asks again ("Now with a roof"),
  //    then agent picks up queued plain "Looks good: Bus stop" via /session/chat (and phone liveButton:true prompt) -> stays waiting!
  const busStop = (await req(maker, '/live/item', { project: 'alpha', title: 'Bus stop', kind: 'media', state: 'done' })).item;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: busStop.id, mark: 'waits' })).status, 200);
  assert.equal((await req(owner, '/live/mark', { project: 'alpha', id: busStop.id, mark: 'approved' })).status, 200);
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: busStop.id, mark: 'waits', reason: 'Now with a roof' })).status, 200);
  const pickupTs1 = Date.now() + 500;
  const buttonLine = 'Looks good: Bus stop';
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'sess-q', total: 2,
    turns: [
      { idx: 0, role: 'user', user_authored: true, from_queue: true, ts: pickupTs1, blocks: [{ kind: 'text', text: buttonLine }] },
      { idx: 1, role: 'user', user_authored: true, ts: pickupTs1 + 10, blocks: [{ kind: 'text', text: buttonLine }] },
    ],
  })).status, 200);
  assert.equal((await req(phone, '/session/prompt', { project: 'alpha', text: buttonLine, liveButton: true }, true)).status, 200);
  const busAfterButton = (await req(owner, `/live/item?project=alpha&id=${busStop.id}`)).item;
  assert.equal(busAfterButton.mark, 'waits', 'button chat note or transcript pickup must never settle the next question');
  assert.equal(busAfterButton.putAway, null);
  assert.equal(busAfterButton.chatAnswer, null);

  // 2. APP TYPED + QUEUE + HUB RESTART: person types "Looks good: Bus stop" in Mac app (/live/chat-sent),
  //    agent asks again ("Now with lights"), hub restarts, agent picks up queued line in /session/chat -> stays waiting!
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(owner, '/live/chat-sent', { project: 'alpha', text: 'Looks good: Bus stop', requestId: 'app-q1' })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${busStop.id}`)).item.putAway.reason, 'chat');
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: busStop.id, mark: 'waits', reason: 'Now with lights' })).status, 200);
  // Retrying the same requestId counts once and does not settle the newer ask.
  assert.equal((await req(owner, '/live/chat-sent', { project: 'alpha', text: 'Looks good: Bus stop', requestId: 'app-q1' })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${busStop.id}`)).item.mark, 'waits');
  await hub.stop();
  hub = await startTestHub({ dir, env });
  const pickupTs2 = Date.now() + 500;
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'sess-q', total: 3,
    turns: [{ idx: 2, role: 'user', user_authored: true, ts: pickupTs2, blocks: [{ kind: 'text', text: 'Looks good: Bus stop' }] }],
  })).status, 200);
  const busAfterAppQueue = (await req(owner, `/live/item?project=alpha&id=${busStop.id}`)).item;
  assert.equal(busAfterAppQueue.mark, 'waits', 'app-sent line picked up after restart must NOT settle newer ask');
  assert.equal(busAfterAppQueue.putAway, null);

  // 3. PHONE TYPED + QUEUE + HUB RESTART: phone sends "Looks good: Train station" via /session/prompt,
  //    agent asks again, hub restarts, agent picks up queued prompt in /session/chat -> Train station stays waiting!
  const station = (await req(maker, '/live/item', { project: 'alpha', title: 'Train station', kind: 'media', state: 'done' })).item;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: station.id, mark: 'waits' })).status, 200);
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(phone, '/session/prompt', { project: 'alpha', text: 'Looks good: Train station', requestId: 'ph-q1' }, true)).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${station.id}`)).item.putAway.reason, 'chat');
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: station.id, mark: 'waits', reason: 'Platform canopy added' })).status, 200);
  await hub.stop();
  hub = await startTestHub({ dir, env });
  const pickupTs3 = Date.now() + 500;
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'sess-q', total: 4,
    turns: [{ idx: 3, role: 'user', user_authored: true, ts: pickupTs3, blocks: [{ kind: 'text', text: 'Looks good: Train station' }] }],
  })).status, 200);
  const stationAfterPhoneQueue = (await req(owner, `/live/item?project=alpha&id=${station.id}`)).item;
  assert.equal(stationAfterPhoneQueue.mark, 'waits', 'phone-sent line picked up after restart must NOT settle newer ask');
  assert.equal(stationAfterPhoneQueue.putAway, null);

  // 4. Terminal-typed lines (/session/chat only) NEVER settle anything; the item safely stays waiting.
  const bridge = (await req(maker, '/live/item', { project: 'alpha', title: 'Footbridge', kind: 'media', state: 'done' })).item;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: bridge.id, mark: 'waits', reason: 'Steel railings' })).status, 200);
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'sess-q', total: 5,
    turns: [{ idx: 4, role: 'user', user_authored: true, ts: Date.now() + 1000, blocks: [{ kind: 'text', text: 'Looks good: Footbridge' }] }],
  })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${bridge.id}`)).item.mark, 'waits');
  assert.equal((await req(owner, `/live/item?project=alpha&id=${bridge.id}`)).item.putAway, null);
});

pgTest('Queued yes from phone and app survives Postgres hub restart and never answers next question', async t => {
  const c = await postgresConnection();
  const url = c.connectionString || `postgres://${c.user}@localhost:${c.port}/${c.database}?host=${encodeURIComponent(c.host)}`;
  const dir = mkdtempSync(join(scratch, 'live-tidy-queue-pg-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'pg', RELAY_DATABASE_URL: url,
    RELAY_ORG_ID: `live-queue-pg-${process.pid}-${Date.now()}`, RELAY_AUTH: 'enforce',
    RELAY_BOOTSTRAP_TOKEN: 'queue-pg-test', RELAY_PUBLIC_PORT: String(publicPort) };
  let hub = await startTestHub({ dir, env });
  t.after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data, pub = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch((pub ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'queue-pg-test' })).status, 200);
  const invMaker = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'write' }] });
  const maker = generate();
  assert.equal((await req(maker, '/enroll', { name: 'maker:alpha', kind: 'agent', token: invMaker.token })).status, 200);
  const invPhone = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'approver' }] });
  const phone = generate();
  assert.equal((await req(phone, '/enroll', { name: 'phone', kind: 'human', token: invPhone.token })).status, 200);

  // Item already approved, phone types "Looks good: Bus stop PG" (even if nothing settled on send, liveChatSent persists via Postgres KV_KEYS!).
  const item = (await req(maker, '/live/item', { project: 'alpha', title: 'Bus stop PG', kind: 'media', state: 'done' })).item;
  assert.equal((await req(owner, '/live/mark', { project: 'alpha', id: item.id, mark: 'approved' })).status, 200);
  assert.equal((await req(phone, '/session/prompt', { project: 'alpha', text: 'Looks good: Bus stop PG' }, true)).status, 200);
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: item.id, mark: 'waits', reason: 'Now with a roof' })).status, 200);

  // Restart hub on Postgres: liveChatSent must survive via saveDelta + KV_KEYS!
  await hub.stop();
  hub = await startTestHub({ dir, env });
  const pickupTs = Date.now() + 500;
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'sess-pg', total: 1,
    turns: [{ idx: 0, role: 'user', user_authored: true, ts: pickupTs, blocks: [{ kind: 'text', text: 'Looks good: Bus stop PG' }] }],
  })).status, 200);
  const after = (await req(owner, `/live/item?project=alpha&id=${item.id}`)).item;
  assert.equal(after.mark, 'waits', 'queued phone line must survive Postgres restart and not settle newer ask');
  assert.equal(after.putAway, null);
});

test('STOP 1b: offline phone yes and real enqueue/dequeue/promptSource=queued rows never settle next question', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-stop1b-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce',
    RELAY_BOOTSTRAP_TOKEN: 'stop1b-test', RELAY_PUBLIC_PORT: String(publicPort) };
  const hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data, pub = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch((pub ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'stop1b-test' })).status, 200);
  const invMaker = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'write' }] });
  const maker = generate();
  assert.equal((await req(maker, '/enroll', { name: 'maker:alpha', kind: 'agent', token: invMaker.token })).status, 200);
  const invPhone = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'approver' }] });
  const phone = generate();
  assert.equal((await req(phone, '/enroll', { name: 'phone', kind: 'human', token: invPhone.token })).status, 200);

  // Harbor lamp: phone sends yes while Mac app is closed (no chat mirror), settles at once;
  // maker asks again; Mac app opens and delivers the queued prompt -> Harbor lamp stays waiting!
  const lamp = (await req(maker, '/live/item', { project: 'alpha', title: 'Harbor lamp', kind: 'media', state: 'done' })).item;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: lamp.id, mark: 'waits' })).status, 200);
  await new Promise(r => setTimeout(r, 10));
  assert.equal((await req(phone, '/session/prompt', { project: 'alpha', text: 'Looks good: Harbor lamp' }, true)).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${lamp.id}`)).item.putAway.reason, 'chat');
  await new Promise(r => setTimeout(r, 15));
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: lamp.id, mark: 'waits', reason: 'Warmer bulb' })).status, 200);
  const deliveredAt = Date.now() + 200;
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'mac-reopen', total: 1,
    turns: [{ idx: 0, role: 'user', user_authored: true, ts: deliveredAt, blocks: [{ kind: 'text', text: 'Looks good: Harbor lamp' }] }],
  })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${lamp.id}`)).item.mark, 'waits');
  assert.equal((await req(owner, `/live/item?project=alpha&id=${lamp.id}`)).item.putAway, null);

  // Harbor bench: real Claude queue records (enqueue row with queued:true, then dequeue/user row with from_queue:true) -> /session/chat settles nothing!
  const bench = (await req(maker, '/live/item', { project: 'alpha', title: 'Harbor bench', kind: 'media', state: 'done' })).item;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: bench.id, mark: 'waits' })).status, 200);
  await new Promise(r => setTimeout(r, 10));
  assert.equal((await req(phone, '/session/prompt', { project: 'alpha', text: 'Looks good: Harbor bench' }, true)).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${bench.id}`)).item.putAway.reason, 'chat');
  await new Promise(r => setTimeout(r, 25));
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: bench.id, mark: 'waits', reason: 'Oak slats' })).status, 200);
  const tEnqueue = deliveredAt + 50;
  const tDequeue = tEnqueue + 400;
  assert.equal((await req(owner, '/session/chat', {
    project: 'alpha', session: 'mac-reopen', total: 3,
    turns: [
      { idx: 1, role: 'user', user_authored: true, queued: true, ts: tEnqueue, blocks: [{ kind: 'text', text: 'Looks good: Harbor bench' }] },
      { idx: 2, role: 'user', user_authored: true, from_queue: true, ts: tDequeue, blocks: [{ kind: 'text', text: 'Looks good: Harbor bench' }] },
    ],
  })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${bench.id}`)).item.mark, 'waits', 'queued/from_queue transcript rows must never settle next question');
  assert.equal((await req(owner, `/live/item?project=alpha&id=${bench.id}`)).item.putAway, null);
});

test('STOP 2: --replaces only retires prior when finished with >=1 file and waiting/seen, same maker/orch only, and restores on stop or unseen put-away', { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-tidy-stop2-'));
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'stop2-test' };
  const hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function req(key, path, data) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const r = await fetch(hub.base + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { ...await r.json(), status: r.status };
  }
  const owner = generate();
  assert.equal((await req(owner, '/enroll', { name: 'owner', kind: 'human', token: 'stop2-test' })).status, 200);
  const enroll = async name => {
    const inv = await req(owner, '/invite', { scopes: [{ project: 'alpha', role: 'write' }] });
    const k = generate();
    assert.equal((await req(k, '/enroll', { name, kind: 'agent', token: inv.token })).status, 200);
    return k;
  };
  const maker = await enroll('maker:alpha');
  const other = await enroll('other:alpha');
  const orch = await enroll('coordinator:alpha');
  assert.equal((await req(orch, '/register', { session: 'coordinator:alpha', project: 'alpha', kind: 'orch' })).status, 200);

  const van = (await req(maker, '/live/item', { project: 'alpha', title: 'Van side', kind: 'media', state: 'done' })).item;
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: van.id, mark: 'waits' })).status, 200);

  // Another agent cannot replace maker's item.
  assert.equal((await req(other, '/live/item', { project: 'alpha', title: 'Hijack', kind: 'media', replaces: van.id })).status, 403);

  // Same maker starts a newer round (running, 0 files): Van side stays waiting in Live.
  const r2 = (await req(maker, '/live/item', { project: 'alpha', title: 'Van side, round 2', kind: 'media', replaces: van.id })).item;
  assert.equal((await req(owner, `/live/item?project=alpha&id=${van.id}`)).item.putAway, null);

  // Finished with 0 files + waits: still NOT ready; Van side stays waiting.
  assert.equal((await req(maker, '/live/item', { project: 'alpha', id: r2.id, state: 'done' })).status, 200);
  assert.equal((await req(maker, '/live/mark', { project: 'alpha', id: r2.id, mark: 'waits' })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${van.id}`)).item.putAway, null);

  // Upload a file while r2 is done+waits -> NOW Van side leaves for Done (newer_round)!
  assert.equal((await req(maker, '/live/file', { project: 'alpha', id: r2.id, upload: 'u-van2', name: 'van2.png', size: png.length, sha256: digest(png), offset: 0, data: png.toString('base64') })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${van.id}`)).item.putAway.reason, 'newer_round');

  // If the new round stops (fails), Van side comes back to Live with its question!
  assert.equal((await req(maker, '/live/item', { project: 'alpha', id: r2.id, state: 'stopped' })).status, 200);
  const vanRestored1 = (await req(owner, `/live/item?project=alpha&id=${van.id}`)).item;
  assert.equal(vanRestored1.putAway, null);
  assert.equal(vanRestored1.mark, 'waits');

  // Re-finish r2 (still waits with file) -> Van side moves to Done again; then orchestrator puts r2 away UNSEEN -> Van side comes back!
  assert.equal((await req(maker, '/live/item', { project: 'alpha', id: r2.id, state: 'done' })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${van.id}`)).item.putAway.reason, 'newer_round');
  assert.equal((await req(orch, '/live/put-away', { project: 'alpha', id: r2.id })).status, 200);
  const vanRestored2 = (await req(owner, `/live/item?project=alpha&id=${van.id}`)).item;
  assert.equal(vanRestored2.putAway, null);
  assert.equal(vanRestored2.mark, 'waits');

  // Orchestrator brings r2 back, unmarks waits (unseen -> Van side still waiting), then owner sees r2 -> Van side retires and stays in Done!
  assert.equal((await req(orch, '/live/bring-back', { project: 'alpha', id: r2.id })).status, 200);
  assert.equal((await req(orch, '/live/mark', { project: 'alpha', id: r2.id, mark: null })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${van.id}`)).item.putAway, null);
  assert.equal((await req(owner, '/live/seen', { project: 'alpha', id: r2.id })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${van.id}`)).item.putAway.reason, 'newer_round');
  assert.equal((await req(orch, '/live/put-away', { project: 'alpha', id: r2.id })).status, 200);
  assert.equal((await req(owner, `/live/item?project=alpha&id=${van.id}`)).item.putAway.reason, 'newer_round', 'once seen, putting new round away keeps prior in Done');
});

test('Exact title only: sentences, missing commas and multi-line notes never settle; optional . or ! allowed', t => {
  const f = unitFixture(); t.after(f.close);
  const hall = f.live.update('alpha', { title: 'Ticket hall', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  const dock = f.live.update('alpha', { title: 'Dock plan', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  const dockLarge = f.live.update('alpha', { title: 'Dock plan, large', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  f.live.mark('alpha', { id: hall, mark: 'waits' }, { name: 'maker:alpha' });
  f.live.mark('alpha', { id: dock, mark: 'waits' }, { name: 'maker:alpha' });
  f.live.mark('alpha', { id: dockLarge, mark: 'waits' }, { name: 'maker:alpha' });
  f.advance(5000);

  // Sentences and extra lines never settle.
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Ticket hall, but make the clock bigger first', { by: 'owner', at: 1_006_000 }), []);
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Ticket hall\nBut make the clock bigger first', { by: 'owner', at: 1_006_500 }), []);
  assert.equal(f.live.view(f.live.lookup('alpha', hall)).mark, 'waits');

  // Missing comma settles nothing (never falls back to prefix "Dock plan").
  assert.deepEqual(f.live.settleFromChat('alpha', 'Looks good: Dock plan large', { by: 'owner', at: 1_007_000 }), []);
  assert.equal(f.live.view(f.live.lookup('alpha', dock)).mark, 'waits');
  assert.equal(f.live.view(f.live.lookup('alpha', dockLarge)).mark, 'waits');

  // Exact title with optional trailing "." or "!" DOES settle.
  const hit1 = f.live.settleFromChat('alpha', 'Looks good: Ticket hall.', { by: 'owner', at: 1_008_000 });
  assert.equal(hit1.length, 1);
  assert.equal(hit1[0].id, hall);
  const hit2 = f.live.settleFromChat('alpha', 'Looks good: Dock plan, large!', { by: 'owner', at: 1_009_000 });
  assert.equal(hit2.length, 1);
  assert.equal(hit2[0].id, dockLarge);
  assert.equal(f.live.view(f.live.lookup('alpha', dock)).mark, 'waits');
});

test('Retention never deletes waiting or brought-back items, counts days from settlement; Undo holds after maker note; Done dot clears once opened', t => {
  const f = unitFixture(); t.after(f.close);
  const DAY = 86400e3;
  f.live.setSettings({ keepDays: 7 });

  // 1. Waiting item and brought-back item survive past 8 days; settled item counts days from settlement.
  const waiting = f.live.update('alpha', { title: 'Still waiting', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  f.live.mark('alpha', { id: waiting, mark: 'waits' }, { name: 'maker:alpha' });
  const brought = f.live.update('alpha', { title: 'Brought back', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  f.live.putAway('alpha', { id: brought, reason: 'put_away' }, { name: 'owner' });
  f.live.bringBack('alpha', { id: brought });
  const settledLate = f.live.update('alpha', { title: 'Settled later', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  f.live.mark('alpha', { id: settledLate, mark: 'waits' }, { name: 'maker:alpha' });

  // 6 days pass while settledLate waits; owner approves it on day 6.
  f.advance(6 * DAY);
  f.live.mark('alpha', { id: settledLate, mark: 'approved' }, { name: 'owner' });
  // Day 8 (endedAt is 8 days old, settledAt is only 2 days old): ALL THREE must still exist!
  f.advance(2 * DAY);
  f.live.sweep();
  assert.ok(f.live.lookup('alpha', waiting), '8-day-old waiting item must never be deleted');
  assert.ok(f.live.lookup('alpha', brought), '8-day-old brought-back item must never be deleted');
  assert.ok(f.live.lookup('alpha', settledLate), 'days must count from settlement, not endedAt');

  // Day 14 (8 days since settledLate was settled): settledLate expires, waiting and brought-back STILL stay!
  f.advance(6 * DAY);
  f.live.sweep();
  assert.ok(f.live.lookup('alpha', waiting));
  assert.ok(f.live.lookup('alpha', brought));
  assert.equal(f.live.lookup('alpha', settledLate), undefined, 'settled item expires 7 days after settlement');

  // 2. After Undo, a maker note keeps the item in Live (holds like Bring back).
  f.live.setSettings({ autoPutAway: false });
  const undoneItem = f.live.update('alpha', { title: 'Undone card', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  f.live.mark('alpha', { id: undoneItem, mark: 'approved' }, { name: 'owner' });
  const applied = f.live.tidyApply(() => true, {}, { name: 'owner' });
  assert.equal(applied.count, 1);
  f.live.setSettings({ autoPutAway: true });
  const undone = f.live.tidyUndo(() => true, { batchId: applied.batchId }, { name: 'owner' });
  assert.equal(undone.count, 1);
  f.live.update('alpha', { id: undoneItem, note: 'Maker follow-up note' }, { name: 'maker:alpha', key: 'maker-key' });
  assert.equal(f.live.view(f.live.lookup('alpha', undoneItem)).putAway, null, 'Undo must hold after a maker note');

  // 3. Done dot clears once the new version was opened, and returns on another new version.
  const dotItem = f.live.update('alpha', { title: 'Poster dot', kind: 'media', state: 'done' }, { name: 'maker:alpha', key: 'maker-key' }).item.id;
  const dotRow = f.live.lookup('alpha', dotItem);
  f.upload(dotRow, 'dot-v1', png, { name: 'v1.png' });
  f.advance(1000);
  f.live.putAway('alpha', { id: dotItem, reason: 'put_away' }, { name: 'owner' });
  assert.equal(f.live.done(() => true, 'owner').hasNew, false);
  f.advance(1000);
  f.upload(dotRow, 'dot-v2', png, { name: 'v2.png' });
  assert.equal(f.live.done(() => true, 'owner').hasNew, true, 'dot turns on when new version arrives');
  f.live.seen('alpha', dotItem, 'owner', dotRow.rev);
  assert.equal(f.live.done(() => true, 'owner').hasNew, false, 'dot clears once the new version was opened');
  f.advance(1000);
  f.upload(dotRow, 'dot-v3', png, { name: 'v3.png' });
  assert.equal(f.live.done(() => true, 'owner').hasNew, true, 'dot returns when another unseen version arrives');
});
