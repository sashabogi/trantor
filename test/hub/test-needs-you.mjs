import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { startTestHub, freePort } from '../lib/test-hub.mjs';
import { eventually } from '../lib/waits.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { needsYouView, chatNeedsYou } from '../../hub/needs-you.mjs';
import { nextMorning } from '../../hub/try-defer.mjs';
import { newerTryBuild } from '../../hub/try-build.mjs';
import { createNotifier } from '../../hub/notifier.mjs';
let passed = 0;
function check(label, run) { run(); console.log(`ok ${++passed} - ${label}`); }
const root = resolve(import.meta.dirname, '../..');
const at = Date.now();
const card = (id, build, project = 'alpha') => ({ id, project, title: `Try ${id}`, status: 'testing', ts: at,
  tryIt: { id: `try-${id}`, what: `Try ${id}`, lookFor: 'It works', build, by: 'lead:alpha', at } });
const state = { tasks: [card(1, 'TestFlight 0.1.0 (44)'), card(2, 'Mac app 2.1.165'),
  { id: 3, project: 'alpha', title: 'Approve ticket', status: 'todo', needsApproval: true, ts: at, by: 'lead:alpha' },
  card(4, 'TestFlight 0.1.0 (44)', 'beta')], taskSeq: 4,
  proposals: [{ id: 1, project: 'alpha', status: 'pending', session: 'seat:alpha', scope: 'A bounded change', ts: at }],
  messages: [{ id: 1, project: 'alpha', from: 'lead:alpha', to: 'person:pat', kind: 'ask', text: 'Which color?', ts: at }], seq: 1,
  requests: [], peers: {}, verifyGates: [{ id: 99, project: 'alpha', status: 'open' }],
  capturePeople: [{ id: 'pat', name: 'Pat', roles: ['owner'], about: 'Decisions', projects: [], identities: ['studio-mac', 'phone'] }],
  identities: {}, sessionPrompts: [], events: [] };
const ctx = { state, canRead: ({ identity }, project) => identity.scopes.some(s => s.project === '*' || s.project === project),
  scopeAllows: (identity, project, role) => identity.scopes.some(s => (s.project === '*' || s.project === project) && s.role === role),
  overseer: { listHolds: () => [{ id: 1, project: 'alpha', session: 'a:alpha', other: 'b:alpha', status: 'pending', file: 'a.js', ts: at }] },
  listNeedsYouChat: () => chatNeedsYou(mirrors, state) };
const identity = { name: 'studio-mac', kind: 'human', scopes: [{ project: 'alpha', role: 'owner' }] };
const block = { kind: 'ask', tool_id: 'q1', ask: [{ question: 'What next?', options: [{ label: 'Go' }] }] };
const mirror = { session: 'main-session', host: 'studio-mac', meta: { blocked: true },
  prompt: { id: 'terminal1', title: 'Allow?', since: at, answerable: true, options: [{ id: 'yes', label: 'Yes' }] },
  turns: new Map([[0, { idx: 0, ts: at, blocks: [block] }]]) };
const mirrors = new Map([['alpha', mirror]]);
check('all six blocking kinds once, gates excluded, tries separate and scoped', () => {
  const view = needsYouView(ctx, identity);
  assert.deepEqual(view.needsYou.map(r => r.kind).sort(), ['approval', 'ask', 'hold', 'proposal', 'question', 'terminal']);
  assert.deepEqual(view.counts, { needsYou: 6, toTry: 2 });
  assert.deepEqual(view.projects, [{ project: 'alpha', needsYou: 6, toTry: 2 }]);
  assert.ok(view.needsYou.every(r => r.project && r.answer.path && r.id && r.title));
});
check('chat/inbox link deduplicates without merging unrelated equal wording', () => {
  block.messageId = 1;
  assert.equal(needsYouView(ctx, identity).counts.needsYou, 5);
  delete block.messageId;
  block.ask[0].question = 'Which color?';
  assert.equal(needsYouView(ctx, identity).counts.needsYou, 6);
});
check('answered, expired and other-person asks disappear', () => {
  state.requests.push({ type: 'question', ref: 1, state: 'expired' });
  assert.equal(needsYouView(ctx, identity).counts.needsYou, 5);
  state.requests.pop();
  state.messages.push({ re: 1, to: 'lead:alpha', from: 'phone', text: 'Blue' });
  assert.equal(needsYouView(ctx, identity).counts.needsYou, 5);
  state.messages.pop();
  assert.equal(needsYouView(ctx, { ...identity, name: 'another-person' }).counts.needsYou, 5);
});
check('in-flight answer suppresses both devices; failed delivery restores question', () => {
  state.sessionPrompts.push({ project: 'alpha', session: 'main-session', kind: 'answer', toolId: 'q1', status: 'queued' });
  assert.equal(needsYouView(ctx, identity).counts.needsYou, 5);
  state.sessionPrompts[0].status = 'failed';
  assert.equal(needsYouView(ctx, identity).counts.needsYou, 6);
  state.sessionPrompts.pop();
  mirror.meta.blocked = false;
  assert.equal(needsYouView(ctx, identity).counts.needsYou, 5, 'only the terminal prompt depends on blocked metadata');
  mirror.meta.blocked = true;
});
check('Code Mode question blocks work even when terminal reports working', () => {
  mirror.meta.blocked = false; mirror.meta.working = true; block.tool_id = 'repl_q1';
  assert.equal(chatNeedsYou(mirrors, state).length, 1);
  block.done = true;
  assert.equal(chatNeedsYou(mirrors, state).length, 0);
  delete block.done; block.tool_id = 'q1'; mirror.meta.blocked = true; mirror.meta.working = false;
});
check('tomorrow 06:00 honors DST, fractional zones and before-six requests', () => {
  assert.equal(new Date(nextMorning(Date.parse('2026-03-28T12:00Z'), 'Europe/Berlin')).toISOString(), '2026-03-29T04:00:00.000Z');
  assert.equal(new Date(nextMorning(Date.parse('2026-10-24T12:00Z'), 'Europe/Berlin')).toISOString(), '2026-10-25T05:00:00.000Z');
  assert.equal(new Date(nextMorning(Date.parse('2026-01-01T00:00Z'), 'Asia/Kathmandu')).toISOString(), '2026-01-02T00:15:00.000Z');
  assert.throws(() => nextMorning(at, 'Bad/Zone'));
});
check('only comparable newer builds supersede; numeric order beats lexical order', () => {
  assert.ok(newerTryBuild('TestFlight 0.1.0 (45)', 'TestFlight 0.1.0 (44)'));
  assert.ok(newerTryBuild('Mac app 2.1.168', 'Mac app 2.1.165'));
  assert.ok(newerTryBuild('Mac app 2.1.10', 'Mac app 2.1.9'));
  for (const text of ['TestFlight 0.1.0 (44)', 'TestFlight 0.1.0 (43)', 'Mac app 0.1.0 (45)', 'unknown', 'TestFlight 0.1.0']) {
    assert.equal(newerTryBuild(text, 'TestFlight 0.1.0 (44)'), false);
  }
});
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
const dir = mkdtempSync(join(root, '.agent-bus-out/needs-you-'));
writeFileSync(join(dir, 'bus.json'), JSON.stringify(state));
const publicPort = await freePort();
const env = { RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'needs-you-test', RELAY_PUBLIC_PORT: String(publicPort), RELAY_STORE: 'json' };
let hub = await startTestHub({ dir, env });
const owner = generate();
async function request(key, path, data, publicOnly = false) {
  const method = data === undefined ? 'GET' : 'POST', body = data === undefined ? undefined : JSON.stringify(data);
  const headers = { 'content-type': 'application/json' };
  if (key) Object.assign(headers, signRequest(key, { method, path, body }));
  const res = await fetch((publicOnly ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers });
  return { status: res.status, data: await res.json(), cache: res.headers.get('cache-control') };
}
async function enroll(name, project, role, kind = 'human') {
  const inv = await request(owner, '/invite', { scopes: [{ project, role }], kind });
  assert.equal(inv.status, 200);
  const key = generate();
  assert.equal((await request(key, '/enroll', { name, kind, token: inv.data.token })).status, 200);
  return key;
}
const list = async (key = owner, publicOnly = false) => {
  const r = await request(key, '/needs-you', undefined, publicOnly);
  assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data;
};
const streams = [];
async function openStream(key, session) {
  const path = `/stream?events=1&session=${session}`, abort = new AbortController();
  const response = await fetch(hub.base + path, { signal: abort.signal, headers: signRequest(key, { method: 'GET', path }) });
  assert.equal(response.status, 200);
  const row = { text: '', abort };
  row.read = (async () => { try { for await (const bytes of response.body) row.text += Buffer.from(bytes); }
    catch (error) { if (!abort.signal.aborted) throw error; } })();
  streams.push(row); return row;
}
async function stop() { for (const s of streams.splice(0)) { s.abort.abort(); await s.read; } await hub.stop(); }
try {
  assert.equal((await request(owner, '/enroll', { name: 'studio-mac', kind: 'human', token: 'needs-you-test' })).status, 200);
  const phone = await enroll('phone', 'alpha', 'approver');
  const reader = await enroll('reader', 'alpha', 'read');
  const beta = await enroll('beta-phone', 'beta', 'approver');
  const agent = await enroll('lead:alpha', 'alpha', 'write', 'agent');
  assert.equal((await request(agent, '/register', { session: 'lead:alpha', project: 'alpha', kind: 'orch' })).status, 200);
  check('signed read, public door, private projects and no-store', () => {});
  assert.equal((await request(null, '/needs-you')).status, 401);
  assert.equal((await request(phone, '/needs-you', undefined, true)).cache, 'no-store');
  assert.ok((await list(phone, true)).toTry.every(r => r.project === 'alpha'));
  assert.ok((await list(beta)).toTry.every(r => r.project === 'beta'));
  const phoneStream = await openStream(phone, 'phone');
  const betaStream = await openStream(beta, 'beta-phone');
  const publish = data => request(owner, '/session/chat', { project: 'alpha', session: mirror.session,
    total: 1, turns: [...mirror.turns.values()], meta: mirror.meta, prompt: mirror.prompt, ...data });
  assert.equal((await publish()).status, 200);
  await eventually(() => phoneStream.text.includes('needs-you.changed'), 'needs-you stream invalidation');
  assert.ok(!betaStream.text.includes('"project":"alpha"'));
  check('chat published once and stream updates are project scoped', () => {});
  const first = (await list(phone, true)).toTry[0];
  const def = { id: first.id, timeZone: 'Europe/Berlin' };
  assert.equal((await request(reader, '/needs-you/defer', def)).status, 403);
  assert.equal((await request(beta, '/needs-you/defer', def)).status, 404);
  assert.equal((await request(agent, '/needs-you/defer', def)).status, 403);
  assert.equal((await request(phone, '/needs-you/defer', { ...def, timeZone: 'Bad/Zone' })).status, 400);
  const before = (await request(agent, '/inbox?session=lead:alpha&peek=1')).data.messages.length;
  const postponed = await request(phone, '/needs-you/defer', def, true);
  assert.equal(postponed.status, 200, JSON.stringify(postponed.data));
  assert.ok(postponed.data.deferredUntil > at);
  assert.equal((await list(phone)).counts.toTry, 1);
  assert.equal((await list(owner)).toTry.find(r => r.id === first.id).deferredUntil, postponed.data.deferredUntil);
  assert.equal((await request(agent, '/inbox?session=lead:alpha&peek=1')).data.messages.length, before);
  check('defer is per person, removed from count, still readable, silent, and rights checked', () => {});
  await stop(); hub = await startTestHub({ dir, env });
  assert.equal((await list(phone)).toTry.find(r => r.id === first.id).deferredUntil, postponed.data.deferredUntil);
  assert.equal((await request(owner, '/needs-you/defer', { id: first.id, undo: true })).status, 200);
  assert.equal((await list(phone)).counts.toTry, 2);
  check('restart persists deferral and another device can undo', () => {});
  assert.equal((await request(owner, '/people', [{ id: 'pat', name: 'Pat', roles: ['owner'], about: 'Decisions', projects: [] }])).status, 200);
  const ownerLinked = await request(phone, '/needs-you/defer', def, true);
  assert.equal(ownerLinked.status, 200);
  assert.equal((await list(owner)).toTry.find(r => r.id === first.id).deferredUntil, ownerLinked.data.deferredUntil);
  await stop(); hub = await startTestHub({ dir, env });
  assert.equal((await list(owner)).toTry.find(r => r.id === first.id).deferredUntil, ownerLinked.data.deferredUntil);
  assert.equal((await request(owner, '/needs-you/defer', { id: first.id, undo: true })).status, 200);
  assert.equal((await list(phone)).counts.toTry, 2);
  check('nameless pairing links owner devices without roster identities, including restart and undo', () => {});

  const savedRequest = { type: 'try', ref: 'try-1', state: 'open', deferrals: { 'person:pat': { until: at + 1000 } } };
  state.requests.push(savedRequest);
  assert.equal(needsYouView(ctx, identity, '', at).counts.toTry, 1);
  assert.equal(needsYouView(ctx, identity, '', at + 1000).counts.toTry, 2);
  state.requests.pop();
  check('next morning restores count at the exact deadline', () => {});
  await publish();
  const question = (await list(phone)).needsYou.find(r => r.kind === 'question');
  assert.equal((await request(phone, question.answer.path, { ...question.answer.body, other: 'Go' }, true)).status, 200);
  assert.ok(!(await list(owner)).needsYou.some(r => r.id === question.id));
  assert.ok(!(await list(phone)).needsYou.some(r => r.id === question.id));
  const ask = (await list(phone)).needsYou.find(r => r.kind === 'ask');
  const replied = await request(phone, ask.answer.path, { ...ask.answer.body, text: 'Blue' }, true);
  assert.equal(replied.status, 200, JSON.stringify(replied.data));
  assert.ok(!(await list(owner)).needsYou.some(r => r.id === ask.id));
  check('existing phone answer routes remove chat and inbox questions on both devices', () => {});
  const proposal = (await list(phone)).needsYou.find(r => r.kind === 'proposal');
  assert.equal((await request(phone, proposal.answer.path, { ...proposal.answer.body, status: 'denied', note: 'Not needed' }, true)).status, 200);
  const approval = (await list(phone)).needsYou.find(r => r.kind === 'approval');
  // The public door opens ticket approval to a person's approving device and to nobody else.
  assert.equal((await request(null, approval.answer.path, approval.answer.body, true)).status, 401);
  assert.equal((await request(generate(), approval.answer.path, approval.answer.body, true)).status, 401);
  for (const refused of [reader, beta, agent]) {
    assert.equal((await request(refused, approval.answer.path, approval.answer.body, true)).status, 403);
  }
  assert.ok((await list(owner)).needsYou.some(r => r.id === approval.id), 'a refused approval changes nothing');
  assert.equal((await request(phone, approval.answer.path, approval.answer.body, true)).status, 200);
  assert.ok(!(await list(owner)).needsYou.some(r => ['proposal', 'approval'].includes(r.kind)));
  check('an approving phone decides proposals and tickets through the public door', () => {});
  const terminal = (await list(phone)).needsYou.find(r => r.kind === 'terminal');
  assert.equal((await request(phone, terminal.answer.path, { ...terminal.answer.body, choice: 'yes' }, true)).status, 200);
  assert.ok(!(await list(owner)).needsYou.some(r => r.id === terminal.id));
  assert.equal((await request(owner, '/policy', { autonomy: { alpha: 3 } })).status, 200);
  const claimant = await enroll('seat:alpha', 'alpha', 'write', 'agent');
  assert.equal((await request(agent, '/claim', { project: 'alpha', file: 'fixture.js', session: 'lead:alpha' })).status, 200);
  assert.equal((await request(claimant, '/claim', { project: 'alpha', file: 'fixture.js', session: 'seat:alpha' })).status, 200);
  const hold = (await list(phone)).needsYou.find(r => r.kind === 'hold');
  assert.ok(hold);
  assert.equal((await request(phone, hold.answer.path, { ...hold.answer.body, status: 'go' }, true)).status, 200);
  assert.ok(!(await list(owner)).needsYou.some(r => r.id === hold.id));
  check('terminal answer and held edit decision clear the same list on both devices', () => {});
  const make = async build => {
    const r = await request(agent, '/task', { project: 'alpha', title: 'New build', status: 'testing',
      tryIt: { what: 'Try the newer build', lookFor: 'Works', build } });
    assert.equal(r.status, 200, JSON.stringify(r.data)); return r.data.task;
  };
  const anotherOld = await make('TestFlight 0.1.0 (44)');
  await make('TestFlight 0.1.0 (45)');
  const newer = await list(phone);
  assert.ok(!newer.toTry.some(r => r.detail.id === 'try-1' || r.detail.card === anotherOld.id));
  assert.ok(newer.toTry.some(r => r.detail.id === 'try-2'));
  assert.ok((await list(beta)).toTry.some(r => r.detail.id === 'try-4'));
  let notices = (await request(agent, '/inbox?session=lead:alpha&peek=1')).data.messages.filter(m => m.text.startsWith('Newer build'));
  assert.equal(notices.length, 1);
  assert.ok(notices[0].text.includes(`#${anotherOld.id}`));
  await make('uncomparable');
  notices = (await request(agent, '/inbox?session=lead:alpha&peek=1')).data.messages.filter(m => m.text.startsWith('Newer build'));
  assert.equal(notices.length, 1);
  assert.equal((await request(phone, '/task/try-answer', { id: 1, tryId: 'try-1', ok: true })).status, 409);
  check('new build retires only same project/product and informs orchestrator once; old answer refused', () => {});
} finally { await stop(); rmSync(dir, { recursive: true, force: true }); }
const pushes = [];
const pushState = { ...state, notificationRefs: [], identities: { device: identity }, devices: [{ pubkey: 'device', apns_token: 'fixture', muted_projects: ['alpha'] }] };
const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const notifier = createNotifier({ state: pushState, markDirty() {}, canRead: ctx.canRead,
  badgeCount: (who, muted) => needsYouView(ctx, who).projects.filter(p => !muted.includes(p.project)).reduce((n, p) => n + p.needsYou, 0),
  env: { APNS_KEY_ID: 'fixture', APNS_TEAM_ID: 'fixture', APNS_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) },
  transport: async request => { pushes.push(JSON.parse(request.body)); return { status: 200 }; }, log() {} });
await notifier.refreshBadges();
assert.equal(pushes.length, 0, 'muted alpha leaves this device badge at zero');
pushState.devices[0].muted_projects = [];
await notifier.refreshBadges();
check('push badge uses shared first count excluding muted projects', () => {
  assert.equal(pushes.length, 1); assert.equal(pushes[0].aps.badge, needsYouView(ctx, identity).counts.needsYou);
});
notifier.close();
console.log(`${passed} checks passed`);
