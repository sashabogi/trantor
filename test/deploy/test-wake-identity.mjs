import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setupWakeIdentity } from '../../lib/setup-wake.mjs';

const identity = { name: 'wake:studio-mac', pubkey: 'fixture' };
const person = { name: 'operator' };
const reply = (ok, body = {}) => ({ ok, status: ok ? 200 : 401, json: async () => body });
test('local setup enrolls its own agent with only global read via an owner invite', async () => {
  const calls = [];
  const result = await setupWakeIdentity({ hub: 'http://127.0.0.1:4477', name: identity.name,
    get: () => null, create: () => identity, owner: async () => person,
    request: async (url, options) => { calls.push({ url, options }); return reply(!url.includes('/events'), url.endsWith('/invite') ? { token: 'fixture-invite' } : {}); },
  });
  assert.equal(result, identity);
  assert.deepEqual(calls[1].options.payload.scopes, [{ project: '*', role: 'read' }]);
  assert.equal(calls[1].options.identity, person);
  assert.equal(calls[2].options.identity, identity);
  assert.equal(calls[2].options.payload.kind, 'agent');
});
test('a remote hub without enrollment only gives owner instructions', async () => {
  const calls = [];
  await assert.rejects(setupWakeIdentity({ hub: 'https://hub.example.invalid', name: identity.name,
    get: () => null, create: () => identity, owner: async () => { throw new Error('must not enroll owner'); },
    request: async url => { calls.push(url); return reply(false); },
  }), /trantor invite.*\*:read.*trantor enroll/);
  assert.equal(calls.length, 1);
});
test('an existing duty identity is reused without creating or enrolling a key', async () => {
  const duty = { name: 'claude:trantor-duty' };
  assert.equal(await setupWakeIdentity({ hub: 'https://hub.example.invalid', get: () => duty,
    create: () => { throw new Error('unexpected create'); }, request: () => { throw new Error('unexpected network'); },
  }), duty);
});
