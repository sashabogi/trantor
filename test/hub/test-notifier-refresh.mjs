import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { createNotifier, hashId } from '../../hub/notifier.mjs';

const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const env = { APNS_KEY_ID: 'test', APNS_TEAM_ID: 'test',
  APNS_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
function fixture(mode) {
  const device = { pubkey: 'owner', apns_token: 'test-device', preview_mode: mode,
    env: 'sandbox', bundle_id: 'ai.trantor.companion' };
  const state = { devices: [device], peers: { seat: { kind: 'agent' } },
    identities: { owner: { name: 'operator', scopes: [{ project: '*', role: 'owner' }] } } };
  const requests = [];
  const notifier = createNotifier({ state, env, markDirty() {}, canRead: () => true,
    transport: async request => { requests.push(request); return { status: 200 }; } });
  return { state, device, requests, notifier };
}

// Every visible alert branch, including both intake.filed titles. Exact bodies
// ensure adding background eligibility cannot expand either preview mode.
const alerts = [
  [{ type: 'hold.opened', holdId: 1 }, 'hold', 1, 'File hold', 'proj', 'HOLD'],
  [{ type: 'verify.gate.opened', gateId: 2 }, 'gate', 2, 'Verify gate', 'proj', 'GATE'],
  [{ type: 'proposal.filed', proposalId: 3 }, 'proposal', 3, 'Proposal', 'proj', 'PROPOSAL'],
  [{ type: 'ask.opened', toolId: 'tool' }, 'ask', hashId('tool'), 'Question', 'proj'],
  [{ type: 'message', msgId: 5, toSession: 'operator' }, 'message', 5, 'Message', 'proj'],
  [{ type: 'presence.offline', id: 6 }, 'presence', 6, 'Seat offline', 'proj'],
  [{ type: 'capture.session_needed', id: 7, text: 'Needs a session' }, 'capture.session_needed', 7, 'Project did not start', 'Needs a session'],
  [{ type: 'capture.session_started', id: 8, text: 'Started' }, 'capture.session_started', 8, 'Project started', 'Started'],
  [{ type: 'handoff.stranded', id: 9, text: 'Restart needed' }, 'handoff.stranded', 9, 'Orchestrator did not restart', 'Restart needed'],
  [{ type: 'intake.pending', id: 10 }, 'intake.pending', 10, 'New ticket from Trantor Tickets', 'No project attached. Start a new project?', 'INTAKE_PENDING'],
  [{ type: 'intake.filed', id: 11 }, 'intake.filed', 11, 'Tickets filed', 'proj', 'INTAKE_FILED'],
  [{ type: 'intake.filed', id: 12, started: true }, 'intake.filed', 12, 'Project started', 'proj', 'INTAKE_FILED'],
  [{ type: 'capture.new', taskId: 13 }, 'capture.new', 13, 'New ticket', 'proj #13'],
  [{ type: 'capture.picked_up', taskId: 14, seat: 'worker', machine: 'box' }, 'capture.picked_up', 14, 'Ticket picked up', 'proj #14 · worker on box'],
  [{ type: 'capture.done', taskId: 15 }, 'capture.done', 15, 'Ticket done', 'proj #15'],
  [{ type: 'capture.stuck', taskId: 16, reason: 'blocked' }, 'capture.stuck', 16, 'Ticket stuck', 'proj #16 · Blocked. Open the card for details.'],
  [{ type: 'capture.approved', taskId: 17 }, 'capture.approved', 17, 'Ticket approved', 'proj', 'CAPTURE_APPROVED'],
];

for (const mode of ['project', 'private']) {
  for (const [event, kind, id, title, body, category] of alerts) {
    test(`${mode} ${event.type} #${id}: one exact alert with refresh eligibility`, async () => {
      const { notifier, state, requests } = fixture(mode);
      await notifier.notify({ project: 'proj', by: 'seat', question: 'SECRET', ...event });
      assert.equal(requests.length, 1);
      const ref = state.notificationRefs[0].ref;
      assert.match(ref, /^[\w-]{32}$/);
      const aps = { alert: { title, body: mode === 'private' ? 'Open Trantor' : body },
        sound: 'default', 'content-available': 1 };
      if (category) aps.category = category;
      const expected = { v: 2, ref, aps, kind, id };
      if (mode !== 'private') {
        expected.project = 'proj';
        if (event.toolId) expected.toolId = event.toolId;
      }
      assert.deepEqual(JSON.parse(requests[0].body), expected);
      assert.equal(requests[0].headers['apns-push-type'], 'alert');
      assert.equal(requests[0].headers['apns-priority'], '10');
      assert.equal(requests[0].headers['apns-topic'], 'ai.trantor.companion');
      assert.equal(requests[0].headers['apns-collapse-id'], mode === 'private' ? ref : event.toolId ? `ask-${event.toolId}` : `${kind}-${id}`);
    });
  }
  const clears = [
    [{ type: 'ask.answered', toolId: 'tool' }, 'ask', hashId('tool')],
    ...['hold', 'verify.gate', 'proposal'].flatMap(prefix =>
      ['decided', 'resolved', 'closed', 'expired', 'withdrawn'].map(suffix => [
        { type: `${prefix}.${suffix}`, [prefix === 'hold' ? 'holdId' : prefix === 'proposal' ? 'proposalId' : 'gateId']: 1 },
        prefix === 'verify.gate' ? 'gate' : prefix, 1])),
  ];
  for (const [event, kind, id] of clears) {
    test(`${mode} ${event.type}: exact silent clear stays unchanged`, async () => {
      const { notifier, state, requests } = fixture(mode);
      await notifier.notify({ project: 'proj', ...event });
      assert.equal(requests.length, 1);
      const ref = state.notificationRefs[0].ref;
      const expected = { v: 2, ref, aps: { 'content-available': 1 }, kind, id };
      if (mode !== 'private') {
        expected.project = 'proj';
        if (event.toolId) expected.toolId = event.toolId;
      }
      assert.deepEqual(JSON.parse(requests[0].body), expected);
      assert.equal(requests[0].headers['apns-push-type'], 'background');
      assert.equal(requests[0].headers['apns-priority'], '5');
      assert.equal(requests[0].headers['apns-collapse-id'], mode === 'private' ? ref : event.toolId ? `ask-${event.toolId}` : `${kind}-${id}`);
    });
  }
  test(`${mode} live activity payload and headers stay unchanged`, async () => {
    const { notifier, device, requests } = fixture(mode);
    const body = { aps: { timestamp: 1800000000, event: 'update',
      'content-state': { state: 'needs-you', count: 1 } } };
    await notifier.sendActivity(device, 'activity-token', body);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].body, JSON.stringify(body));
    assert.equal(requests[0].path, '/3/device/activity-token');
    assert.equal(requests[0].headers['apns-push-type'], 'liveactivity');
    assert.equal(requests[0].headers['apns-priority'], '5');
    assert.equal(requests[0].headers['apns-topic'], 'ai.trantor.companion.push-type.liveactivity');
  });
  test(`${mode} capture decision still suppresses the duplicate alert`, async () => {
    const { notifier, requests } = fixture(mode);
    await notifier.notify({ type: 'proposal.filed', proposalId: 3, project: 'proj', captureNotice: true });
    assert.equal(requests.length, 0);
  });
}
