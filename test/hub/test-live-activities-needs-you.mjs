import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { createLiveActivities } from '../../hub/live-activities.mjs';
import { createNeedsYouRuntime } from '../../hub/routes/needs-you.mjs';
import { createAuthRuntime } from '../../hub/auth.mjs';
import { needsYouItem } from '../../hub/needs-you.mjs';

function clock() {
  let at = 100000, seq = 0;
  const timers = new Map();
  return { now: () => at,
    setTimer(fn, delay) { const handle = { id: ++seq, unref() {} }; timers.set(handle.id, { fn, at: at + delay }); return handle; },
    clearTimer: handle => timers.delete(handle?.id),
    async advance(ms) {
      const end = at + ms;
      for (;;) {
        const next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!next) break;
        at = next[1].at; timers.delete(next[0]); next[1].fn(); await settle();
      }
      at = end; await settle();
    }, size: () => timers.size };
}
function fixture() {
  const timer = clock(), pushes = [], holds = [], chat = [];
  const person = name => ({ name, pubkey: name, kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  const owner = person('owner'), phone = person('phone'), other = person('other');
  owner.name = 'studio-person';
  const devices = [phone, other].map(who => ({ pubkey: who.pubkey, apns_token: `device-${who.name}`, muted_projects: ['muted'] }));
  const state = { identities: { owner, phone, other }, devices, peers: {}, messages: [], requests: [], tasks: [], proposals: [],
    verifyGates: [], capturePeople: [{ id: 'owner', identities: ['studio-person'], roles: ['owner'] }, { id: 'other', identities: ['other'], roles: [] }], aliases: {}, inviteTokens: { pairing: { kind: 'human', name: '', pubkey: phone.pubkey, createdBy: owner.pubkey, used: true } } };
  const auth = createAuthRuntime({ state, markDirty() {}, AUTH_MODE: 'enforce' });
  let status = 200;
  const ctx = { state, ...auth, now: timer.now, overseer: { listHolds: () => holds }, listNeedsYouChat: () => chat,
    pushEventToStreams() {} };
  const runtime = createNeedsYouRuntime(ctx, timer);
  const live = createLiveActivities({ state, markDirty() {}, canRead: auth.canRead, now: timer.now, ...timer,
    needsYou: (identity, muted) => runtime.activitySummary(identity, muted),
    notifier: { configured: true, async sendActivity(device, token, payload) {
      pushes.push({ who: device.pubkey, token, at: timer.now(), ...payload.aps }); return { status };
    } } });
  ctx.notifyNeedsYou = () => live.refresh();
  const refresh = async () => { runtime.refresh(); await settle(); };
  const register = async (index = 0) => live.register(devices[index], `activity-${index}`, `push-${index}`);
  const addAsk = (id, project = 'alpha', to = 'person:owner', ts = id) => state.messages.push({ id, project, to, from: `lead-${project}`, kind: 'ask', text: `Question ${id}`, ts });
  const last = (who = 'phone') => pushes.findLast(p => p.who === who)?.['content-state'];
  return { timer, pushes, state, devices, owner, phone, other, runtime, live, holds, chat, refresh, register, addAsk, last,
    fail: () => { status = 500; }, recover: () => { status = 200; },
    close() { runtime.close(); live.close?.(); } };
}

test('activity count and first entry equal the per-person list and badge, omitting muted projects, gates and tries', async () => {
  const f = fixture();
  try {
    f.addAsk(1, 'muted'); f.addAsk(2, 'zeta', 'person:owner', 50); f.addAsk(3, 'alpha', 'person:owner', 10);
    f.addAsk(4, 'alpha', 'person:other', 1);
    f.state.verifyGates.push({ id: 1, project: 'alpha', status: 'open', ts: 0 });
    f.state.tasks.push({ id: 7, project: 'alpha', title: 'Try', status: 'testing', tryIt: { id: 'try', by: 'lead', at: 0, what: 'Try this' } });
    await f.refresh(); await f.register(); await f.register(1);
    for (const [index, identity] of [f.phone, f.other].entries()) {
      const rows = f.runtime.view(identity).needsYou.filter(row => !f.devices[index].muted_projects.includes(row.project));
      assert.equal(f.last(identity.name).needsYouCount, rows.length);
      assert.equal(f.last(identity.name).needsYouCount, f.runtime.badgeCount(identity, ['muted']));
      assert.equal(f.last(identity.name).project, rows[0].project);
      assert.equal(f.last(identity.name).seat, rows[0].from);
      const ref = f.state.notificationRefs.find(r => r.ref === f.last(identity.name).targetRef);
      assert.equal(ref.kind, 'message'); assert.equal(ref.id, rows[0].detail.id);
    }
    assert.equal(f.last().needsYouCount, 2); assert.equal(f.last('other').needsYouCount, 1);
  } finally { f.close(); }
});

test('all blocking kinds, including intake, use the shared list and existing payload fields', async () => {
  const f = fixture();
  try {
    f.holds.push({ id: 1, project: 'alpha', session: 'codex:alpha', file: 'x', ts: 1, status: 'pending' });
    f.state.proposals.push({ id: 2, project: 'alpha', session: 'claude:alpha', scope: 'Change', ts: 2, status: 'pending' });
    f.state.tasks.push({ id: 3, project: 'alpha', by: 'lead:alpha', title: 'Approve', ts: 3, needsApproval: true, status: 'todo', source: 'capture' });
    f.chat.push(needsYouItem('question', 'chat:tool', 'beta', 'studio-mac', 4, 'Question?', '/session/answer', { session: 'chat', toolId: 'tool' }, {}));
    f.chat.push(needsYouItem('terminal', 'chat:screen', 'beta', 'studio-mac', 5, 'Allow?', '/session/answer', { session: 'chat', toolId: 'screen' }, {}));
    f.state.captureIntake = { tickets: [{ id: 1, state: 'intake', session: { id: 'recording' }, ts: 6, recorded_by: { name: 'Pat' } }] };
    await f.refresh(); await f.register();
    for (const expected of ['hold', 'proposal', 'approval', 'question', 'terminal', 'intake']) {
      const rows = f.runtime.view(f.phone).needsYou;
      assert.equal(rows[0].kind, expected);
      assert.equal(f.last().needsYouCount, rows.length);
      assert.equal(f.last().seat, rows[0].answer.body.session || rows[0].from);
      assert.equal(f.last().project, rows[0].project || null);
      assert.deepEqual(Object.keys(f.last()).sort(), ['schemaVersion', 'state', 'workingCount', 'needsYouCount', 'additionalWorkingCount', 'startedAt', 'targetRef', 'project', 'seat', 'vendor', 'confirmedAt'].sort());
      if (expected === 'hold') f.holds.length = 0;
      if (expected === 'proposal') f.state.proposals.length = 0;
      if (expected === 'approval') f.state.tasks.length = 0;
      if (['question', 'terminal'].includes(expected)) f.chat.shift();
      await f.refresh(); await f.timer.advance(10000);
    }
  } finally { f.close(); }
});

test('bursts send at most once per ten seconds, latest count and first entry win per device', async () => {
  const f = fixture();
  try {
    f.addAsk(1); await f.refresh(); await f.register(); await f.register(1);
    const before = f.pushes.length;
    f.addAsk(2); await f.refresh(); await f.timer.advance(1000);
    f.addAsk(3, 'beta', 'person:owner', 0); await f.refresh(); await f.timer.advance(8999);
    assert.equal(f.pushes.length, before);
    await f.timer.advance(1);
    assert.equal(f.pushes.length, before + 1);
    assert.equal(f.last().needsYouCount, 3); assert.equal(f.last().project, 'beta');
    assert.equal(f.last('other').needsYouCount, 0);
    assert.equal(f.pushes.at(-1).at - f.pushes[0].at, 10000);
    f.state.messages.pop(); await f.refresh(); await f.timer.advance(1000);
    f.addAsk(3, 'beta', 'person:owner', 0); await f.refresh(); await f.timer.advance(10000);
    assert.equal(f.pushes.length, before + 1, 'return to sent summary cancels the trailing push');
  } finally { f.close(); }
});

test('same count with a new first entry sends; countdown, timestamps, detail and later entry changes do not', async () => {
  const f = fixture();
  try {
    const row = needsYouItem('terminal', 'chat:screen', 'alpha', 'studio-mac', 1,
      'Run? Claude Code will automatically block this request in 1:18', '/session/answer', { session: 'chat', toolId: 'screen' }, { text: 'details' });
    f.chat.push(row); f.addAsk(2, 'beta');
    await f.refresh(); await f.register(); const before = f.pushes.length;
    row.title = row.title.replace('1:18', '\n 1:17'); row.detail.text = 'new detail'; row.ts = 1.5;
    f.state.messages[0].text = 'A later entry changed';
    await f.refresh(); await f.timer.advance(10000);
    assert.equal(f.pushes.length, before);
    row.title = row.title.replace('block', 'allow'); await f.refresh(); await settle();
    assert.equal(f.pushes.length, before + 1, 'real first title change is pushed');
    row.id = 'terminal:alpha:next'; row.answer.body.toolId = 'next';
    await f.refresh(); await f.timer.advance(10000);
    assert.equal(f.pushes.length, before + 2, 'same count, different first item');
  } finally { f.close(); }
});

test('muting and privacy changes reread the device, and unregister cancels trailing work', async () => {
  const f = fixture();
  try {
    f.addAsk(1); f.addAsk(2, 'beta'); await f.refresh(); await f.register();
    f.devices[0].muted_projects.push('alpha'); f.devices[0].preview_mode = 'private';
    await f.live.notify({ type: 'device.updated' }); await f.timer.advance(10000);
    assert.equal(f.last().needsYouCount, 1);
    for (const key of ['project', 'seat', 'vendor']) assert.equal(f.last()[key], null);
    f.addAsk(3, 'beta'); await f.refresh(); await f.timer.advance(1000);
    const before = f.pushes.length;
    f.live.unregister('phone', 'activity-0', 'push-0'); await f.timer.advance(10000);
    assert.equal(f.pushes.length, before);
  } finally { f.close(); }
});

test('failed deliveries retry the latest snapshot within the limit; revoked devices never receive queued work', async () => {
  const f = fixture();
  try {
    f.addAsk(1); f.fail(); await f.refresh(); await f.register();
    f.recover(); f.addAsk(2); await f.refresh(); await f.timer.advance(10000);
    assert.equal(f.pushes.length, 2); assert.equal(f.last().needsYouCount, 2);
    f.addAsk(3); await f.refresh(); await f.timer.advance(1000);
    f.phone.revoked = true; await f.timer.advance(10000);
    assert.equal(f.pushes.length, 2); assert.equal(f.state.liveActivities.length, 0);
  } finally { f.close(); }
});

test('token rotation and replacement preserve the per-device limit and discard old queued snapshots', async () => {
  const f = fixture();
  try {
    f.addAsk(1); await f.refresh(); await f.register();
    f.addAsk(2); await f.refresh(); await f.timer.advance(1000);
    await f.live.register(f.devices[0], 'activity-0', 'rotated');
    assert.equal(f.pushes.length, 1);
    await f.timer.advance(9000);
    assert.equal(f.pushes.length, 2); assert.equal(f.pushes.at(-1).token, 'rotated');
    assert.equal(f.last().needsYouCount, 2);
    const replacement = f.live.register(f.devices[0], 'replacement', 'replacement-token');
    await settle(); await f.timer.advance(9999);
    assert.equal(f.pushes.length, 2);
    await f.timer.advance(1); assert.equal(await replacement, true);
    assert.equal(f.pushes.length, 3); assert.equal(f.pushes.at(-1).event, 'end');
    f.addAsk(3); await f.refresh(); await f.timer.advance(10000);
    assert.equal(f.pushes.length, 4); assert.equal(f.pushes.at(-1).token, 'replacement-token');
    assert.equal(f.last().needsYouCount, 3);
    for (let i = 1; i < f.pushes.length; i++) assert.ok(f.pushes[i].at - f.pushes[i - 1].at >= 10000);
  } finally { f.close(); }
});

test('other workers do not trigger a blocking-entry push; close cancels timers and pending replacement', async () => {
  const f = fixture();
  try {
    f.addAsk(1); await f.refresh(); await f.register();
    f.state.peers['codex:alpha'] = { project: 'alpha', kind: 'agent', phase: 'working', phaseSince: 100000, _on: true, llm: 'codex' };
    await f.live.peerChanged('codex:alpha'); await f.timer.advance(10000);
    assert.equal(f.pushes.length, 1, 'featured ask is unchanged');
    assert.equal(f.last().seat, 'lead-alpha', 'never substitute a worker for the first ask');
    f.addAsk(2); await f.refresh(); await settle();
    const replacement = f.live.register(f.devices[0], 'replacement', 'replacement-token');
    await settle(); assert.ok(f.timer.size() > 0);
    const before = f.pushes.length;
    f.close(); await replacement; await f.timer.advance(10000);
    assert.equal(f.timer.size(), 0); assert.equal(f.pushes.length, before);
  } finally { f.close(); }
});
