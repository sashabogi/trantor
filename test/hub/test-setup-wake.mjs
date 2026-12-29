import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { loadOrCreate, signRequest } from '../../lib/identity.mjs';
import { startTestHub } from '../lib/test-hub.mjs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('setup wake reads all projects with an invited read-only key and needs no duty', { timeout: 25000 }, async () => {
  const dir = join(process.env.HOME, 'hub');
  mkdirSync(dir);
  const env = { RELAY_AUTH: 'enforce', RELAY_ENROLL: 'tofu', RELAY_DUTY_SESSION: '', RELAY_DUTY_UNDELIVERED_MS: '600' };
  let hub = await startTestHub({ dir, ticks: true, env });
  const owner = loadOrCreate('operator', 'human');
  const wake = loadOrCreate('wake:studio-mac', 'agent');
  const request = async (identity, method, path, payload) => {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    const r = await fetch(hub.base + path, { method, body, headers: { 'content-type': 'application/json', ...signRequest(identity, { method, path, body }) } });
    return { status: r.status, body: await r.json() };
  };
  const post = async (path, body) => { const r = await request(owner, 'POST', path, body); assert.equal(r.status, 200, JSON.stringify(r.body)); return r; };
  const api = async path => {
    const r = await request(wake, 'GET', path);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body;
  };
  const socketPath = join(process.env.HOME, 'receiver.sock');
  const pollStamp = join(process.env.HOME, 'poll');
  const received = [];
  const server = createServer(socket => {
    let text = '';
    socket.on('data', chunk => { text += chunk; });
    socket.on('end', () => { received.push(text); writeFileSync(pollStamp, String(Date.now() + 1)); socket.end(); });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  const run = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../fixtures/setup-wake-poller.mjs', import.meta.url)), hub.base, socketPath, pollStamp], { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] });
    let error = '';
    child.stderr.on('data', chunk => { error += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.on('error', reject);
    child.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(error || `poller exit ${code}`)); });
  });
  try {
    assert.equal((await post('/enroll', { name: owner.name, kind: 'human', scopes: [{ project: '*', role: 'owner' }] })).status, 200);
    const invite = await post('/invite', { name: wake.name, kind: 'agent', scopes: [{ project: '*', role: 'read' }] });
    assert.equal(invite.status, 200);
    assert.equal((await request(wake, 'POST', '/enroll', { name: wake.name, kind: 'agent', token: invite.body.token })).status, 200);
    assert.equal((await request(wake, 'POST', '/send', { to: 'idle:alpha', text: 'forbidden', project: 'alpha' })).status, 403);
    const receivers = {};
    for (const project of ['alpha', 'beta']) {
      const receiver = receivers[project] = loadOrCreate(`idle:${project}`, 'agent');
      assert.equal((await request(receiver, 'POST', '/enroll', { name: receiver.name, kind: 'agent', project })).status, 200);
      assert.equal((await request(receiver, 'POST', '/register', { session: receiver.name, project, status: 'idle' })).status, 200);
    }
    await post('/policy', { autonomy: { alpha: 0 } });
    await post('/send', { from: owner.name, to: 'idle:alpha', project: 'alpha', text: 'private body stays on bus' });
    await post('/send', { from: owner.name, to: 'idle:beta', project: 'beta', text: 'already read' });
    await request(receivers.beta, 'GET', '/inbox?session=idle:beta');
    await hub.tick('dutyTick', { later: 1800 });
    const events = await api('/events?by=hub%3Aduty');
    assert.equal(events.events.length, 1, 'one wake event, no duty-dark event');
    assert.match(events.events[0].text, /UNDELIVERED.*idle:alpha/);
    await run();
    assert.equal(received.length, 1);
    assert.doesNotMatch(received[0], /private body/);
    await run();
    assert.equal(received.length, 1, 'fresh poller does not wake twice');
    assert.equal((await request(owner, 'GET', '/inbox?session=operator&peek=1')).body.messages.length, 0, 'no warning to sender');
    await hub.tick('persist');
    await hub.stop();
    hub = await startTestHub({ dir, ticks: true, env });
    await hub.tick('dutyTick', { later: 2000 });
    await run();
    assert.equal(received.length, 1, 'hub and poller restart preserve deduplication');
    assert.equal((await api('/events?by=hub%3Aduty')).events.length, 1, 'event survives without duplication');
  } finally {
    await hub.stop();
    await new Promise(resolve => server.close(resolve));
  }
});
