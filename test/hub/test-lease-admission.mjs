import assert from 'node:assert/strict';
import test from 'node:test';
import { primaryHost } from '../../lib/orchestration.mjs';

const host = { project: 'demo', machine: 'laptop', session: 'laptop:demo', pubkey: 'key', checkout: process.cwd(), hub: 'http://isolated.invalid' };
const policies = new Map([['demo', [host]]]);

test('print-mode MCP never selects a primary, even with inherited orchestrator environment', () => {
  const args = { ...host, policies, directory: process.cwd() };
  for (const entry of ['sdk-cli', 'sdk-ts', 'sdk-py']) {
    assert.equal(primaryHost({ ...args, env: { TRANTOR_ORCH: 'demo', CLAUDE_CODE_ENTRYPOINT: entry } }), null);
  }
  assert.equal(primaryHost({ ...args, env: { CLAUDE_CODE_ENTRYPOINT: 'cli' } }), host);
});

test('crew seats never select a primary with inherited orchestrator environment', () => {
  const args = { ...host, policies, directory: process.cwd() };
  assert.equal(primaryHost({ ...args, env: { TRANTOR_ORCH: 'demo', TRANTOR_SEAT: 'codex-19', CLAUDE_CODE_ENTRYPOINT: 'cli' } }), null);
});
