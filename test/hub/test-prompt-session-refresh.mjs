import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { startTestHub } from '../lib/test-hub.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';

const scratch = new URL('../../.agent-bus-out/', import.meta.url).pathname;
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(join(scratch, 'prompt-session-'));
const hub = await startTestHub({ dir, env: { RELAY_AUTH: 'enforce' } });
const key = generate();
async function request(method, path, fields) {
  const body = fields === undefined ? undefined : JSON.stringify(fields);
  const response = await fetch(hub.base + path, { method, headers: {
    'content-type': 'application/json', ...signRequest(key, { method, path, body }),
  }, body });
  return { status: response.status, body: await response.json() };
}
try {
  assert.equal((await request('POST', '/enroll', { name: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] })).status, 200);
  const publish = session => request('POST', '/session/chat', { project: 'demo', session, total: 0, turns: [], meta: { agent: 'codex' } });
  await publish('s1');
  const queued = await request('POST', '/session/prompt', { project: 'demo', text: 'Continue' });
  assert.equal(queued.status, 200);
  await publish('s2');
  const claimed = await request('POST', '/session/prompt/claim', { id: queued.body.id, host: 'studio-mac' });
  assert.equal(claimed.body.prompt.session, 's1', 'ordinary prompt keeps the session seen when queued, not at claim time');
  const refusal = 'The session changed; refresh before sending.';
  const ack = await request('POST', '/session/prompt/ack', { id: queued.body.id, host: 'studio-mac', outcome: 'not_ready', error: refusal });
  assert.equal(ack.status, 200);
  const receipt = await request('GET', `/session/prompt?id=${queued.body.id}`);
  assert.equal(receipt.body.status, 'failed');
  assert.equal(receipt.body.error, refusal, 'phone can identify the definite pre-delivery refusal');
  const stale = await request('POST', '/session/prompt', { project: 'demo', text: 'Continue', session: 's1' });
  assert.equal(stale.status, 409, 'explicit stale phone target must not be silently redirected');
  const fresh = await request('POST', '/session/prompt', { project: 'demo', text: 'Continue', session: 's2' });
  assert.equal(fresh.status, 200);
  const freshClaim = await request('POST', '/session/prompt/claim', { id: fresh.body.id, host: 'studio-mac' });
  assert.equal(freshClaim.body.prompt.session, 's2');
  const foreign = await request('POST', '/session/prompt', { project: 'other', text: 'Continue', session: 's2' });
  assert.equal(foreign.status, 409, 'session belongs to the requested project');
  const queue = await request('GET', '/session/prompts?project=demo');
  assert.equal(queue.body.prompts.length, 2, 'refusals enqueue nothing');
  console.log('prompt session refresh: 11 assertions passed');
} finally { await hub.stop(); rmSync(dir, { recursive: true, force: true }); }
