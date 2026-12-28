import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createAuthRuntime } from '../../hub/auth.mjs';
import { needsYouView } from '../../hub/needs-you.mjs';
import { createNeedsYouRuntime } from '../../hub/routes/needs-you.mjs';
import { intakeView } from '../../lib/capture/intake-state.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { startTestHub } from '../lib/test-hub.mjs';

const person = (name, project = '*', role = 'owner', kind = 'human') => ({ name, kind, scopes: [{ project, role }] });
const ticket = (id, session = 'recording') => ({ id, ticket: `${session}/${id}`, session: { id: session, title: 'A recording' },
  title: `Ticket ${id}`, text: 'Large private ticket body', recorded_by: { name: 'Pat' }, by: 'recorder', machine: 'studio-mac', ts: id, state: 'intake' });
function fixture() {
  const owner = person('owner');
  const state = { messages: [], requests: [], tasks: [], proposals: [], capturePeople: [], aliases: {},
    identities: { owner }, captureIntake: { seq: 3, announced: [], tickets: [ticket(1), ticket(2), ticket(3, 'another')] } };
  const auth = createAuthRuntime({ state, markDirty() {}, AUTH_MODE: 'enforce' });
  const ctx = { state, ...auth, overseer: { listHolds: () => [] }, listNeedsYouChat: () => [] };
  return { state, ctx, owner };
}

test('one blocking row per recording includes count, recorder, filing targets and Mac marker', () => {
  const { ctx, owner, state } = fixture();
  state.captureIntake.tickets.push({ ...ticket(4), state: 'filed', project: 'alpha' });
  const view = needsYouView(ctx, owner);
  assert.deepEqual(view.counts, { needsYou: 2, toTry: 0 });
  assert.deepEqual(view.projects, [{ project: '', needsYou: 2, toTry: 0 }]);
  const row = view.needsYou[0];
  assert.equal(row.kind, 'intake'); assert.equal(row.project, ''); assert.equal(row.where, 'mac');
  assert.equal(row.id, 'intake::recording'); assert.equal(row.from, 'Pat');
  assert.match(row.title, /Pat recorded 2 tickets via studio-mac/);
  assert.match(row.title, /No project attached/);
  assert.equal(row.detail.count, 2);
  assert.deepEqual(row.detail.session, ticket(1).session);
  assert.deepEqual(row.detail.tickets, state.captureIntake.tickets.slice(0, 2).map(intakeView));
  assert.deepEqual(row.answer, { path: '/intake/file', body: { project: '', ids: [1, 2] } });
  assert.ok(!JSON.stringify(view).includes('Large private ticket body'));
});

test('intake visibility exactly follows GET /intake, including global versus project owner', () => {
  const { ctx } = fixture();
  for (const identity of [person('owner'), person('project-owner', 'alpha'), person('approver', '*', 'approver'),
    person('reader', '*', 'read'), person('agent', '*', 'owner', 'agent')]) {
    const admitted = ctx.authorize({ identity }, 'GET', '/intake', '').ok;
    assert.equal(needsYouView(ctx, identity).counts.needsYou, admitted ? 2 : 0, identity.name);
  }
});

test('only intake may have an empty project and project-scoped reads omit it', () => {
  const { ctx, owner, state } = fixture();
  state.tasks.push({ id: 1, project: '', title: 'Not an intake', needsApproval: true, status: 'todo' });
  ctx.listNeedsYouChat = () => [{ id: 'question::bad', kind: 'question', project: '', title: 'Not an intake' }];
  assert.ok(needsYouView(ctx, owner).needsYou.every(row => row.kind === 'intake'));
  assert.deepEqual(needsYouView(ctx, owner, 'alpha').counts, { needsYou: 0, toTry: 0 });
});

test('intake changes refresh the recording and badge, including a partial filing', () => {
  const { ctx, owner, state } = fixture();
  let now = 10000;
  const events = [];
  const runtime = createNeedsYouRuntime({ ...ctx, now: () => now, pushEventToStreams: event => events.push(event) });
  try {
    runtime.refresh();
    assert.equal(runtime.badgeCount(owner, ['alpha']), 2);
    assert.equal(runtime.badgeCount(person('reader', '*', 'read')), 0);
    assert.equal(events.length, 1); assert.equal(events[0].project, '');
    state.captureIntake.tickets[0].state = 'filed'; now += 1001;
    runtime.changed({ type: 'intake.filed', project: 'alpha' });
    assert.equal(events.length, 2, 'remaining ticket count changes the recording title');
    assert.equal(runtime.badgeCount(owner), 2);
    assert.equal(runtime.view(owner).needsYou[0].id, 'intake::recording', 'stable after partial filing');
    state.captureIntake.tickets[1].state = 'filed'; now += 1001;
    runtime.afterWrite('POST', '/intake/file', 200);
    assert.equal(runtime.badgeCount(owner), 1);
    state.captureIntake.tickets[2].state = 'filed'; now += 1001;
    runtime.changed({ type: 'intake.filed', project: 'alpha' });
    assert.equal(runtime.badgeCount(owner), 0);
    assert.equal(events.length, 4);
  } finally { runtime.close(); }
});

test('signed HTTP list has the same intake rights and filing removes its row', { timeout: 45000 }, async () => {
  const root = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'needs-you-intake-'));
  const { state } = fixture();
  state.identities = {}; state.projectMeta = { alpha: {} };
  writeFileSync(join(dir, 'bus.json'), JSON.stringify(state));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'intake-test-only', RELAY_STORE: 'json' } });
  const owner = generate();
  const call = async (key, path, data) => {
    const method = data === undefined ? 'GET' : 'POST', body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json', ...signRequest(key, { method, path, body }) };
    const response = await fetch(hub.base + path, { method, body, headers });
    return { status: response.status, data: await response.json() };
  };
  try {
    assert.equal((await call(owner, '/enroll', { name: 'owner', kind: 'human', token: 'intake-test-only' })).status, 200);
    for (const [name, project, role] of [['project-owner', 'alpha', 'owner'], ['reader', '*', 'read'], ['other-owner', '*', 'owner']]) {
      const invite = await call(owner, '/invite', { kind: 'human', scopes: [{ project, role }] });
      const key = generate();
      assert.equal((await call(key, '/enroll', { name, kind: 'human', token: invite.data.token })).status, 200);
      const intake = await call(key, '/intake'), needs = await call(key, '/needs-you');
      assert.equal(needs.status, 200);
      assert.equal(needs.data.counts.needsYou, intake.status === 200 ? 2 : 0, name);
    }
    const list = await call(owner, '/needs-you');
    assert.equal(list.data.counts.needsYou, 2);
    const row = list.data.needsYou[0];
    const filed = await call(owner, row.answer.path, { ...row.answer.body, project: 'alpha' });
    assert.equal(filed.status, 200, JSON.stringify(filed.data));
    const after = await call(owner, '/needs-you');
    assert.ok(!after.data.needsYou.some(item => item.id === row.id));
    assert.equal(after.data.needsYou.filter(item => item.kind === 'intake').length, 1);
    assert.equal((await call(owner, '/intake')).data.tickets.length, 1);
  } finally { await hub.stop(); rmSync(dir, { recursive: true, force: true }); }
});
