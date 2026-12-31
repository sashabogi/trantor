import assert from 'node:assert/strict';
import { test } from 'node:test';
import { performance } from 'node:perf_hooks';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createNeedsYouRuntime } from '../../hub/routes/needs-you.mjs';
import { needsYouView, chatNeedsYou, personKey } from '../../hub/needs-you.mjs';
import { createNotifier } from '../../hub/notifier.mjs';

function clock() {
  let at = 100000, seq = 0;
  const timers = new Map();
  return { now: () => at,
    setTimer: (fn, delay) => { const id = ++seq; const handle = { id, unref() {} }; timers.set(id, { fn, at: at + delay }); return handle; },
    clearTimer: handle => timers.delete(handle?.id),
    advance(ms) { at += ms; for (const [id, timer] of [...timers]) if (timer.at <= at) { timers.delete(id); timer.fn(); } },
    size: () => timers.size };
}
function fixture() {
  const timer = clock(), events = [];
  const owner = { name: 'studio-mac', kind: 'human', pubkey: 'owner-key', scopes: [{ project: '*', role: 'owner' }] };
  const state = { messages: [], requests: [], tasks: [], proposals: [], sessionPrompts: [], capturePeople: [], inviteTokens: {}, identities: { 'owner-key': owner } };
  let reads = 0;
  const ctx = { state, now: timer.now, canRead: ({ identity }, p) => identity.scopes.some(s => s.project === '*' || s.project === p),
    scopeAllows: (identity, p, role) => identity.scopes.some(s => (s.project === '*' || s.project === p) && s.role === role),
    overseer: { listHolds: () => [] }, listNeedsYouChat: () => { reads++; return []; }, pushEventToStreams: e => events.push(e) };
  const task = { id: 1, project: 'alpha', title: 'Approve', summary: 'Short explanation', by: 'lead:alpha', priority: 'high',
    status: 'todo', needsApproval: true, ts: timer.now(), log: [{ text: 'private internal log' }] };
  state.tasks.push(task);
  return { ctx, state, owner, task, timer, events, reads: () => reads };
}

test('one preparation for people only; refresh coalesces to one second and preserves trailing change', () => {
  const f = fixture();
  for (let i = 0; i < 30; i++) f.state.identities[`human-${i}`] = { ...f.owner, name: `human-${i}` };
  for (let i = 0; i < 270; i++) f.state.identities[`seat-${i}`] = { ...f.owner, kind: 'agent', name: `seat-${i}` };
  const runtime = createNeedsYouRuntime(f.ctx, f.timer);
  try {
    runtime.refresh();
    assert.equal(f.reads(), 1, 'shared rows prepared once');
    assert.equal(runtime.badgeCount(f.owner, ['alpha']), 0);
    assert.equal(runtime.badgeCount(f.state.identities['seat-1']), 0, 'no seat projection');
    for (let i = 0; i < 50; i++) { f.task.title = `Change ${i}`; runtime.refresh(); }
    assert.equal(f.reads(), 1);
    f.timer.advance(999); assert.equal(f.reads(), 1);
    f.timer.advance(1); assert.equal(f.reads(), 2);
    assert.equal(f.events.length, 2);
    runtime.afterWrite('POST', '/heartbeat', 200);
    runtime.changed({ type: 'presence.online', project: 'alpha' });
    f.timer.advance(1000); assert.equal(f.reads(), 2, 'presence and heartbeat do not schedule work');
    runtime.afterWrite('POST', '/task/update', 200);
    assert.equal(f.reads(), 3);
  } finally { runtime.close(); }
});

test('fingerprints omit detail, timestamps and countdown ticks but retain real title changes', () => {
  const f = fixture();
  const row = { id: 'terminal:alpha:one', project: 'alpha', kind: 'terminal', ts: 1,
    title: 'Run? Claude Code will automatically block this request in 1:18', detail: { text: 'tick' }, answer: { body: {} } };
  f.ctx.listNeedsYouChat = () => [row];
  const runtime = createNeedsYouRuntime(f.ctx, f.timer);
  try {
    runtime.refresh(); assert.equal(f.events.length, 1);
    f.task.log.push({ text: 'more log' }); row.ts = 200000;
    row.title = 'Run? Claude Code will automatically block this request in\n 1:17'; row.detail.text = 'changed';
    f.timer.advance(1000); runtime.refresh();
    assert.equal(f.events.length, 1);
    row.title = row.title.replace('block', 'allow');
    f.timer.advance(1000); runtime.refresh(); assert.equal(f.events.length, 2);
  } finally { runtime.close(); }
});

test('an approval row carries only what an app shows', () => {
  const f = fixture(), row = needsYouView(f.ctx, f.owner).needsYou[0];
  assert.deepEqual(Object.keys(row.detail).sort(), ['id', 'priority', 'text', 'title', 'who']);
  assert.ok(!JSON.stringify(row).includes('private internal log'));
});

test('a Claude question mirrored as a screen prompt with another id counts once', () => {
  const f = fixture();
  const mirror = { session: 'main', host: 'studio-mac', meta: { blocked: true, agent: 'claude' },
    turns: new Map([[0, { idx: 0, blocks: [{ kind: 'tool', tool: 'AskUserQuestion', tool_id: 'ask-1', ask: [{ question: 'Ship?' }] }] }]]),
    prompt: { id: 'screen_other', kind: 'permission', title: 'Ship?', options: [{ id: 'yes', label: 'Yes' }] } };
  assert.equal(chatNeedsYou(new Map([['alpha', mirror]]), f.state).length, 1);
  mirror.prompt.title = 'Allow a different command?';
  assert.equal(chatNeedsYou(new Map([['alpha', mirror]]), f.state).length, 2, 'a separate permission remains visible');
  mirror.prompt.title = 'Ship?';
  f.state.sessionPrompts.push({ project: 'alpha', session: 'main', kind: 'answer', toolId: 'ask-1', status: 'queued' });
  assert.equal(chatNeedsYou(new Map([['alpha', mirror]]), f.state).length, 0, 'answer suppresses the other representation too');
});

test('unnamed phone pairing shares owner without a roster; named guests and other owners stay separate', () => {
  const f = fixture();
  const phone = { name: 'phone', kind: 'human', pubkey: 'phone-key', scopes: [{ project: '*', role: 'approver' }] };
  f.state.identities['phone-key'] = phone;
  f.state.inviteTokens.fixture = { kind: 'human', name: '', pubkey: 'phone-key', createdBy: 'owner-key', used: true };
  assert.equal(personKey(f.state, phone), personKey(f.state, f.owner));
  const other = { ...f.owner, name: 'other-owner', pubkey: 'other-key' };
  assert.notEqual(personKey(f.state, phone), personKey(f.state, other));
  f.state.inviteTokens.fixture.name = 'another-person';
  assert.notEqual(personKey(f.state, phone), personKey(f.state, f.owner));
  f.state.inviteTokens.fixture.name = '';
  f.state.capturePeople.push({ id: 'guest', identities: ['phone'], roles: [] });
  assert.equal(personKey(f.state, phone), 'person:guest');
});

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const env = { APNS_KEY_ID: 'fixture', APNS_TEAM_ID: 'fixture', APNS_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
test('silent clears keep background priority; badges coalesce per device, last count wins, muted omitted', async () => {
  const f = fixture(), pushes = [];
  const device = { pubkey: 'owner-key', apns_token: 'fixture', muted_projects: ['beta'] };
  f.state.devices = [device]; let count = 3;
  const notifier = createNotifier({ state: f.state, env, markDirty() {}, canRead: f.ctx.canRead,
    now: f.timer.now, timers: f.timer, badgeCount: (_who, muted) => count + (muted.includes('beta') ? 0 : 5),
    transport: async request => { pushes.push({ body: JSON.parse(request.body), headers: request.headers }); return { status: 200 }; }, log() {} });
  try {
    await notifier.notify({ type: 'hold.decided', holdId: 1, project: 'alpha' });
    assert.equal(pushes[0].headers['apns-push-type'], 'background');
    assert.equal(pushes[0].headers['apns-priority'], '5');
    assert.equal(pushes[0].body.aps.badge, undefined);
    await notifier.refreshBadges();
    assert.equal(pushes.at(-1).body.aps.badge, 3);
    const first = pushes.length;
    await notifier.refreshBadges(); assert.equal(pushes.length, first);
    count = 4; await notifier.refreshBadges(); count = 8; await notifier.refreshBadges();
    assert.equal(pushes.length, first);
    f.timer.advance(10000); await new Promise(resolve => setImmediate(resolve));
    assert.equal(pushes.length, first + 1); assert.equal(pushes.at(-1).body.aps.badge, 8);
    count = 2; await notifier.refreshBadges(); count = 8; await notifier.refreshBadges();
    f.timer.advance(10000); await new Promise(resolve => setImmediate(resolve));
    assert.equal(pushes.length, first + 1, 'returning to the last sent count cancels the queued push');
    await notifier.notify({ type: 'hold.opened', holdId: 2, project: 'beta' });
    assert.equal(pushes.length, first + 1);
  } finally { notifier.close?.(); }
});

test('badge changes reach only their device and revoked identities cancel pending delivery', async () => {
  const f = fixture(), pushes = [], counts = new Map([['studio-mac', 1], ['other-person', 2]]);
  f.state.identities.other = { name: 'other-person', kind: 'human', scopes: [{ project: 'beta', role: 'read' }] };
  f.state.devices = [{ pubkey: 'owner-key', apns_token: 'device-one' }, { pubkey: 'other', apns_token: 'device-two' }];
  const notifier = createNotifier({ state: f.state, env, markDirty() {}, canRead: f.ctx.canRead,
    now: f.timer.now, timers: f.timer, badgeCount: who => counts.get(who.name),
    transport: async request => { pushes.push({ path: request.path, badge: JSON.parse(request.body).aps.badge }); return { status: 200 }; }, log() {} });
  try {
    await notifier.refreshBadges(); assert.equal(pushes.length, 2);
    counts.set('studio-mac', 3); await notifier.refreshBadges();
    f.timer.advance(10000); await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(pushes.at(-1), { path: '/3/device/device-one', badge: 3 });
    assert.equal(pushes.length, 3);
    counts.set('studio-mac', 4); await notifier.refreshBadges();
    f.owner.revoked = true;
    f.timer.advance(10000); await new Promise(resolve => setImmediate(resolve));
    assert.equal(pushes.length, 3);
  } finally { notifier.close(); }
});

test('access-table documentation has no inserted blank lines', () => {
  const header = readFileSync(new URL('../../hub/access-table.mjs', import.meta.url), 'utf8').split('const row =')[0].trim();
  assert.equal(header.split('\n\n').length, 2);
});

// Counts records handed out and rights checks: wall time failed on a busy machine (#19109).
test('production-sized refresh reads each list a fixed number of times', () => {
  const f = fixture(); f.state.tasks = [];
  for (let i = 0; i < 5000; i++) f.state.messages.push({ id: i, project: `project${i % 40}`, from: 'lead', to: 'owner',
    kind: i < 1000 ? 'ask' : 'status', text: `Question ${i}`, ts: i });
  for (let i = 0; i < 1000; i++) f.state.requests.push({ type: 'question', ref: i, state: i < 960 ? 'answered' : 'open', input: {} });
  for (let i = 0; i < 10000; i++) f.state.tasks.push({ id: i, project: `project${i % 40}`, title: 'Ticket', status: i < 9960 ? 'done' : 'todo', needsApproval: i >= 9960, ts: i });
  for (let i = 1; i < 300; i++) f.state.identities[`identity${i}`] = { ...f.owner, name: `identity${i}`, kind: i < 30 ? 'human' : 'agent' };
  const mirrors = new Map(Array.from({ length: 40 }, (_, i) => [`project${i}`, { session: `chat${i}`, host: 'studio-mac', meta: { blocked: true },
    prompt: { id: `screen${i}`, title: 'Allow?', since: 1 }, turns: new Map() }]));
  f.ctx.listNeedsYouChat = () => chatNeedsYou(mirrors, f.state);
  const reads = {}, sizes = {};
  for (const name of ['messages', 'requests', 'tasks']) {
    reads[name] = 0; sizes[name] = f.state[name].length;
    f.state[name] = new Proxy(f.state[name], { get(target, key) {
      if (/^\d+$/.test(String(key))) reads[name]++;
      return target[key];
    } });
  }
  let rights = 0;
  const { canRead } = f.ctx;
  f.ctx.canRead = (...args) => { rights++; return canRead(...args); };
  const runtime = createNeedsYouRuntime(f.ctx, f.timer);
  try {
    const start = performance.now(); runtime.refresh(); const elapsed = performance.now() - start;
    console.log(`refresh: ${elapsed.toFixed(2)} ms; 5000 messages, 1000 requests, 10000 cards, 300 identities (30 people), 40 chats`);
    console.log(JSON.stringify({ reads, rights }));
    for (const name of Object.keys(reads)) {
      assert.ok(reads[name] >= sizes[name], `${name} were read`);
      assert.ok(reads[name] <= 2 * sizes[name], `${reads[name]} reads of ${sizes[name]} ${name}: more than two passes`);
    }
    assert.ok(rights <= 30 * 40, `${rights} rights checks for 30 people and 40 projects`);
  } finally { runtime.close(); }
});
