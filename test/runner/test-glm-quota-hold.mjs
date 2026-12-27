// #15788: replay a GLM banner-only stall with a spent Z.ai plan through the real runner.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { drillEnv } from '../drill-env.mjs';
import { spawnRunner, killRunner } from '../lib/runner-process.mjs';
import { whileRunning } from '../lib/drill-waits.mjs';
import { reasonWithBalances, quotaResetAt, isBoundedPark } from '../../lib/turn-policy.mjs';
import { owes } from '../lib/seat-file.mjs';

const spent = { provider: 'zai', ok: true, kind: 'quota', remainingPct: 0 };
test('a silent watchdog stall needs balance evidence; explicit errors retain their cause', () => {
  assert.equal(reasonWithBalances('stalled', [spent]), 'exhausted');
  assert.equal(isBoundedPark(reasonWithBalances('stalled', [spent])), false);
  for (const rows of [[], [{ ...spent, ok: false }], [{ ...spent, remainingPct: 90 }], [{ ...spent, remainingPct: null }]]) {
    assert.equal(reasonWithBalances('stalled', rows), 'stalled');
  }
  for (const reason of ['auth', 'backend-error', 'crashed', 'out-of-memory']) {
    assert.equal(reasonWithBalances(reason, [spent]), reason);
  }
  assert.equal(quotaResetAt([{ ...spent, resetTime: 2000 }], 1000), 2000);
  assert.equal(quotaResetAt([{ ...spent, resetTime: 900 }], 1000), 0);
});

test('GLM holds the owed contract once, names quota and reset, then resumes automatically', { timeout: 60000 }, async t => {
  const output = new URL('../../.agent-bus-out/', import.meta.url);
  mkdirSync(output, { recursive: true });
  const root = mkdtempSync(new URL('glm-hold-', output).pathname);
  // One hook, in this order: the runner still writes here until it is stopped.
  let runner, hub;
  t.after(async () => {
    if (runner) await killRunner(runner);
    hub?.closeAllConnections(); hub?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const home = join(root, 'home'), repo = join(root, 'repo'), bin = join(root, 'bin');
  for (const dir of [home, repo, bin]) mkdirSync(dir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: 'ignore' });
  git('init', '-q', '-b', 'seat/glm');
  git('config', 'user.name', 'drill'); git('config', 'user.email', 'drill@example.test');
  writeFileSync(join(repo, 'seed'), 'seed\n'); git('add', 'seed'); git('commit', '-qm', 'seed');
  const turns = join(root, 'turns'), reset = join(root, 'reset');
  writeFileSync(join(bin, 'herdr'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'opencode'), `#!/bin/sh
if ! grep -q 'NEW BUS MESSAGE' "$HOME/.agent-bus/turn-glm-glm-hold.txt"; then
  echo 'Kickoff complete. Waiting for a direct contract with the assigned files and verification command.'
  exit 0
fi
date +%s >> '${turns}'
echo '> build · glm-5.4'
if [ "$(wc -l < '${turns}')" -gt 1 ]; then
  echo 'Provider resumed after the quota reset and the assigned contract is available for the next work step.'
  exit 0
fi
sleep 30
`, { mode: 0o755 });
  // Only provider HTTP is replaced; the real balances adapter parses the real Z.ai row shape.
  const hook = join(root, 'provider.mjs');
  writeFileSync(hook, `import { writeFileSync } from 'node:fs';
const original = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  if (String(url).startsWith('https://api.z.ai/')) {
    const until = Date.now() + 7000;
    if (String(url).includes('/quota/limit')) writeFileSync(${JSON.stringify(reset)}, String(until));
    return new Response(JSON.stringify(String(url).includes('/quota/limit')
      ? { data: { limits: [{ type: 'TOKENS_LIMIT', percentage: 100, nextResetTime: until }] } }
      : { data: [] }), { status: 200 });
  }
  return original(url, opts);
};`);
  const sends = []; let handed = false;
  hub = http.createServer((req, res) => {
    let body = ''; req.on('data', part => body += part);
    req.on('end', () => {
      const url = new URL(req.url, 'http://test');
      const reply = value => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/send') { sends.push(JSON.parse(body)); return reply({ ok: true, id: sends.length }); }
      if (url.pathname === '/poll') {
        if (!handed) { handed = true; return reply({ messages: [{ id: 7, from: 'drillhost:glm-hold', to: 'glm:glm-hold', text: 'contract: work card #7001 now', ts: Date.now() }], cursor: 7 }); }
        return setTimeout(() => reply({ messages: [], cursor: 7 }), 100);
      }
      if (url.pathname === '/policy') return reply({ links: [], autonomy: { '*': 1 } });
      if (url.pathname === '/events') return reply({ events: [], cursor: 0 });
      if (url.pathname === '/inbox') return reply({ messages: [], cursor: 0 });
      if (url.pathname === '/contracts') return reply({ contracts: [] });
      if (url.pathname === '/lessons') return reply({ lessons: [] });
      return reply({ ok: true });
    });
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  let logs = '';
  runner = spawnRunner(['bin/crew-runner.mjs', 'glm', repo], {
    cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
    env: drillEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--import=${pathToFileURL(hook)}`,
      ZAI_API_KEY: 'test-key', TRANTOR_NO_KEYCHAIN: '1', TRANTOR_NO_DESKTOP_NOTIFY: '1', RELAY_HOST_ID: 'drillhost',
      RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_PROJECT: 'glm-hold', RELAY_AGENT: 'glm',
      CREW_MODEL: 'zai-coding-plan/glm-5.4', CREW_KICKOFF: 'say hi and end your turn',
      TRANTOR_TURN_WATCHDOG_MS: '2500', TRANTOR_TURN_MAX_MS: '20000', TRANTOR_TURN_CEILING_MS: '20000', TRANTOR_RETRY_MS: '100' }),
  });
  runner.stdout.on('data', part => logs += part); runner.stderr.on('data', part => logs += part);
  const waitFor = (condition, what) => whileRunning(runner, condition, what, () => logs);
  const count = () => existsSync(turns) ? readFileSync(turns, 'utf8').trim().split('\n').length : 0;
  await waitFor(() => sends.some(row => /PARKED/.test(row.text)), 'the park notice');
  const notices = () => sends.filter(row => /PARKED|turn FAILED|probable cause/.test(row.text));
  assert.equal(notices().length, 1, JSON.stringify(sends));
  assert.match(notices()[0].text, /exhausted.*retries when the window ends.*probable cause: quota/);
  assert.equal(count(), 1, 'no handoff turn against a spent plan');
  const until = Number(readFileSync(reset, 'utf8'));
  assert.ok(until > Date.now());
  assert.ok(notices()[0].text.includes(new Date(until).toLocaleString()), 'notice names the provider reset time');
  assert.ok(owes(join(home, '.agent-bus', 'pending-glm-glm-hold.json')), 'contract remains owed');
  await waitFor(() => count() !== 1 || Date.now() >= until - 200, 'the quota window to end');
  assert.equal(count(), 1, 'no retries before quota reset');
  await waitFor(() => count() === 2, 'the turn after the reset');
  assert.ok(Date.now() >= until, 'automatic retry follows reset');
  assert.equal(notices().length, 1, 'one notice during the hold');
});
