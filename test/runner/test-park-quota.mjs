import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { once } from 'node:events';
import { drillEnv, reapOnExit } from '../drill-env.mjs';
import { parkOf } from '../lib/seat-file.mjs';

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
let passed = 0;
let failed = 0;
function check(name, run) {
  try { run(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`); }
}

async function runnerCase(name, until, rows = []) {
  const root = mkdtempSync(resolve('.agent-bus-out/park-quota-'));
  const home = join(root, 'home'), repo = join(root, 'repo'), bin = join(root, 'bin');
  for (const path of [join(home, '.agent-bus'), repo, bin]) mkdirSync(path, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['-c', 'user.name=drill', '-c', 'user.email=drill@example.test', 'commit', '--allow-empty', '-qm', 'seed'], { cwd: repo });
  const clock = join(root, 'clock.mjs');
  const clockValue = join(root, 'now');
  writeFileSync(clockValue, String(NOW));
  const loader = join(root, 'loader.mjs');
  writeFileSync(clock, `import { register } from 'node:module'; import { readFileSync } from 'node:fs'; Date.now = () => Number(readFileSync(${JSON.stringify(clockValue)}, 'utf8')); register(${JSON.stringify(loader)}, import.meta.url);`);
  writeFileSync(loader, `export async function load(url, context, next) {
    if (url.endsWith('/lib/balances.mjs')) return { format: 'module', shortCircuit: true,
      source: 'export * from ' + JSON.stringify(url + '?real') + '; export async function fetchBalances() { if (' + ${JSON.stringify(String(name === 'hourly'))} + ' && Date.now() === ${NOW}) return []; return ' + ${JSON.stringify(JSON.stringify(rows))} + '; }' };
    return next(url, context);
  }`);
  writeFileSync(join(bin, 'herdr'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\necho work >> "$QUOTA_WORKED"\necho "OpenAI Codex fixture completed the requested work and reported its result."\n', { mode: 0o755 });
  const sends = [];
  let polls = 0, finish;
  const finished = new Promise(resolve => { finish = resolve; });
  const hub = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const path = new URL(req.url, 'http://fixture').pathname;
      const reply = data => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (path === '/send') { sends.push(JSON.parse(body)); return reply({ ok: true, id: sends.length }); }
      if (path === '/poll') {
        polls++;
        if (polls === 1) return reply({ cursor: 1, messages: [{ id: 77, from: 'owner@fixture', to: 'codex:tt-quota', text: 'contract: inspect the fixture', ts: NOW }] });
        if (name === 'hourly' && polls === 2) {
          writeFileSync(clockValue, String(NOW + HOUR));
          return reply({ cursor: 1, messages: [] });
        }
        finish();
        return reply({ cursor: 1, messages: [] });
      }
      if (path === '/inbox') return reply({ cursor: 0, messages: [] });
      if (path === '/peers') return reply({ peers: [] });
      if (path === '/lessons') return reply({ lessons: [] });
      if (path === '/policy') return reply({ links: [] });
      if (path === '/events') return reply({ events: [], cursor: 0 });
      return reply({ ok: true });
    });
  });
  hub.listen(0, '127.0.0.1'); await once(hub, 'listening');
  const state = { cursor: 0, retryAt: until, parkState: { reason: 'exhausted', until, ts: NOW - HOUR, held: 0, bounded: false }, attempted: [] };
  const worked = join(root, 'worked');
  const child = reapOnExit(spawn(process.execPath, ['--import', clock, 'bin/crew-runner.mjs', 'codex', repo, '--await-contract'], {
    env: drillEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: `http://127.0.0.1:${hub.address().port}`,
      RELAY_PROJECT: 'tt-quota', RELAY_AGENT: 'codex', CREW_RELEASE_STATE: JSON.stringify(state),
      TRANTOR_NO_DESKTOP_NOTIFY: '1', QUOTA_WORKED: worked }), stdio: ['ignore', 'pipe', 'pipe'],
  }));
  let output = ''; child.stdout.on('data', c => { output += c; }); child.stderr.on('data', c => { output += c; });
  let timer;
  try {
    await Promise.race([finished, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`runner deadline: ${output}`)), 30_000);
    }), once(child, 'exit').then(() => { throw new Error(`runner exited: ${output}`); })]);
  } finally {
    clearTimeout(timer);
    const exited = once(child, 'exit');
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; }
    hub.closeAllConnections(); await new Promise(resolve => hub.close(resolve));
  }
  let ran = false;
  try { ran = readFileSync(worked, 'utf8').includes('work'); } catch {}
  const boot = sends.find(s => s.to === 'all' && /reporting/.test(s.text));
  if (name === 'future') {
    check('future reset: boot says parked and when, never ready', () => {
      assert.match(boot?.text || '', /parked.*exhausted/i); assert.match(boot.text, /2027/); assert.doesNotMatch(boot.text, /ready for a contract/);
    });
    check('future reset: contract sender immediately hears why, when and held', () => {
      const notices = sends.filter(s => s.to === 'owner@fixture' && s.re === 77);
      assert.equal(notices.length, 1); assert.match(notices[0].text, /parked.*exhausted/i); assert.match(notices[0].text, /held/i); assert.match(notices[0].text, /2027/);
    });
    check('future reset does not run a turn', () => assert.equal(ran, false));
    check('park file retains reset and contract receipt for the next release', () => {
      const saved = parkOf(join(home, '.agent-bus/park-codex-tt-quota.json'));
      assert.equal(saved.until, until); assert.deepEqual(saved.notifiedContracts, ['owner@fixture:77']);
    });
  } else check(`${name}: quota park releases the next contract`, () => assert.equal(ran, true));
}

mkdirSync(resolve('.agent-bus-out'), { recursive: true });
await runnerCase('future', NOW + HOUR);
await runnerCase('past', NOW - 1);
await runnerCase('fresh balance', Number.MAX_SAFE_INTEGER, [{ provider: 'codex', kind: 'windows', ok: true, windows: [{ usedPct: 81 }] }]);
await runnerCase('hourly', Number.MAX_SAFE_INTEGER, [{ provider: 'codex', kind: 'windows', ok: true, windows: [{ usedPct: 81 }] }]);
const { nextPark, restorePark, quotaCheckDue, reviewQuotaPark, parkReceipt, recordParkReceipt, parkDescription } = await import('../../lib/runner-park.mjs');
let clock = NOW;
let reads = 0;
let balances = [];
const review = park => reviewQuotaPark(park, { provider: 'codex', machine: 'fixture', now: () => clock,
  readBalances: async () => { reads++; return balances; } });
let park = nextPark(null, { reason: 'exhausted' }, clock);
check('unknown quota gets an hourly review', () => assert.equal(quotaCheckDue(park, clock), NOW + HOUR));
for (let release = 0; release < 5; release++) park = restorePark(JSON.parse(JSON.stringify({ parkState: park })));
check('five release restarts preserve the review deadline', () => assert.equal(quotaCheckDue(park, clock), NOW + HOUR));
await review(park);
check('no repeated provider probes before review time', () => assert.equal(reads, 0));
clock += HOUR;
park = (await review(park)).park;
check('hourly review runs even with no reset or balances', () => { assert.equal(reads, 1); assert.equal(park.quotaCheckAt, clock + HOUR); });
const unknown = () => ({ ...park, quotaCheckAt: clock, until: Number.MAX_SAFE_INTEGER });
const good = { provider: 'codex', machine: 'fixture', kind: 'windows', ok: true, windows: [{ usedPct: 81 }] };
for (const [name, row] of [
  ['wrong provider', { ...good, provider: 'claude' }],
  ['wrong machine', { ...good, machine: 'elsewhere' }],
  ['unreachable provider', { ...good, ok: false }],
  ['stale cache', { ...good, windows: [{ usedPct: 10, stale: true }] }],
  ['cache predates park', { ...good, windows: [{ usedPct: 10, observedAt: NOW - 1 }] }],
  ['unknown usage', { ...good, windows: [{ usedPct: null }] }],
  ['empty windows', { ...good, windows: [] }],
  ['weekly exhausted', { ...good, windows: [{ usedPct: 5 }, { usedPct: 100 }] }],
  ['locked window', { ...good, windows: [{ usedPct: 5, locked: 'blocked' }] }],
]) {
  balances = [row];
  const result = await review(unknown());
  check(`${name} cannot release a quota park`, () => assert.ok(result.park));
}
balances = [good];
const available = await review(unknown());
check('81 percent used has room', () => assert.equal(available.park, null));
let known = nextPark(null, { reason: 'exhausted', resetAt: clock + HOUR }, clock);
known = nextPark(known, { reason: 'exhausted' }, clock + 1);
check('renewal without reset evidence preserves known deadline', () => assert.equal(known.until, clock + HOUR));
known = restorePark({ parkState: known });
clock += HOUR;
const reset = await review(known);
check('known reset releases without another provider read', () => assert.equal(reset.park, null));
balances = [{ ...good, windows: [{ usedPct: 100, resetsAt: clock + HOUR }] }];
const discovered = await review(unknown());
check('fresh spent balance supplies a previously missing reset', () => assert.equal(discovered.park.until, clock + HOUR));
balances = [good];
const lifted = await review({ ...discovered.park, quotaCheckAt: clock });
check('a date taken from a balance ends with a later reading that shows room', () => { assert.equal(lifted.park, null); assert.equal(lifted.retry.trial, true); });
balances = [{ ...good, windows: [{ usedPct: 100, resetsAt: clock + 3 * HOUR }] }];
const moved = await review({ ...discovered.park, quotaCheckAt: clock });
check('a later reading moves the date', () => assert.equal(moved.park.until, clock + 3 * HOUR));
balances = [];
const silent = await review({ ...discovered.park, quotaCheckAt: clock });
check('no reading leaves the date as it is', () => assert.equal(silent.park.until, clock + HOUR));
balances = [good];
const future = await review({ ...nextPark(null, { reason: 'exhausted', resetAt: clock + HOUR }, clock), quotaCheckAt: clock });
check('a date the provider named remains authoritative', () => assert.ok(future.park));
const guessed = nextPark(null, { reason: 'exhausted', resetAt: clock + HOUR, estimate: true }, clock);
check('a renewal keeps knowing where its date came from', () => {
  assert.equal(nextPark(guessed, { reason: 'exhausted' }, clock + 1).estimate, true);
  assert.equal(nextPark(guessed, { reason: 'exhausted', resetAt: clock + 2 * HOUR }, clock + 1).estimate, undefined);
});
const message = { id: 77, from: 'owner@fixture' };
const receipt = parkReceipt(park, message, 'codex:fixture', true, clock);
check('receipt includes reason, unknown reset, next check and held state', () => {
  assert.match(receipt.payload.text, /exhausted.*reset unknown.*balance recheck.*held/);
  assert.equal(receipt.payload.re, 77);
});
park = recordParkReceipt(park, receipt.key);
park = restorePark(JSON.parse(JSON.stringify({ parkState: park })));
check('same contract is not answered again after release restart', () => assert.equal(parkReceipt(park, message, 'codex:fixture'), null));
park = nextPark(park, { reason: 'exhausted' }, clock);
check('same contract is not answered again after park renewal', () => assert.equal(parkReceipt(park, message, 'codex:fixture'), null));
check('new contract receives its own answer', () => assert.ok(parkReceipt(park, { ...message, id: 78 }, 'codex:fixture')));
check('dropped contract explicitly says not held', () => assert.match(parkReceipt(park, { ...message, id: 79 }, 'codex:fixture', false, clock).payload.text, /not held/));
const local = at => new Date(at).toLocaleString();
check('a notice names the local time and how to start the seat now', () => {
  assert.ok(parkDescription({ reason: 'exhausted', until: NOW + HOUR }, NOW, 'trantor up codex').includes(local(NOW + HOUR)));
  const blindLine = parkDescription(nextPark(null, { reason: 'exhausted' }, NOW), NOW, 'trantor up codex');
  assert.ok(blindLine.includes(local(NOW + HOUR))); assert.match(blindLine, /`trantor up codex` starts it now/);
  assert.match(parkReceipt(nextPark(null, { reason: 'exhausted' }, NOW), message, 'codex:fixture', true, NOW, 'trantor up codex').payload.text, /trantor up codex/);
});
const look = (park, rows, seat = {}) => reviewQuotaPark(park, { provider: 'codex', machine: 'fixture', now: () => clock, readBalances: async () => rows, ...seat });
clock = NOW + HOUR;
const waiting = () => nextPark(null, { reason: 'exhausted' }, NOW);
for (const [provider, plan] of [['openai', 'codex'], ['anthropic', 'claude'], ['zhipu', 'zai'], ['glm', 'zai']]) {
  const seen = await look(waiting(), [{ ...good, provider: plan }], { provider, subject: 's-seat' });
  check(`a ${provider} seat reads the ${plan} row`, () => assert.equal(seen.park, null));
}
const mine = await look(waiting(), [{ ...good, subject: 's-one' }], { subject: 's-one' });
const other = await look(waiting(), [{ ...good, subject: 's-two' }], { subject: 's-one' });
check('room counts on the same account only', () => { assert.equal(mine.park, null); assert.ok(other.park); });
const others = [{ ...good, subject: 's-other', windows: [{ usedPct: 100, resetsAt: clock + 144 * HOUR }] }];
for (const [provider, plan] of [['openai', 'codex'], ['anthropic', 'claude'], ['zhipu', 'zai']]) {
  const seen = await look(waiting(), others.map(row => ({ ...row, provider: plan })), { provider, subject: 's-seat' });
  check(`another account's row sets no date for ${provider}`, () => assert.equal(seen.park.until, Number.MAX_SAFE_INTEGER));
}
const qwen = { provider: 'qwen', machine: 'fixture', kind: 'quota', ok: true, remainingPct: null };
const early = await look(waiting(), [qwen], { provider: 'qwen' });
clock = NOW + 5 * HOUR;
const late = await look({ ...waiting(), quotaCheckAt: clock }, [qwen], { provider: 'qwen' });
const spentRow = await look({ ...waiting(), quotaCheckAt: clock }, [{ ...qwen, remainingPct: 0 }], { provider: 'qwen' });
check('a seat without a readable balance gets one attempt after five hours', () => {
  assert.ok(early.park); assert.equal(late.park, null); assert.equal(late.retry.trial, true); assert.ok(spentRow.park);
});
let again = waiting();
const pauses = [];
for (let round = 0; round < 5; round++) {
  clock = again.quotaCheckAt;
  const { retry } = await look(again, [good]);
  again = nextPark(retry, { reason: 'exhausted' }, clock);
  pauses.push((again.quotaCheckAt - clock) / HOUR);
}
check('each refused attempt lengthens the same wait', () => {
  assert.deepEqual(pauses, [2, 4, 8, 8, 8]); assert.equal(again.ts, NOW); assert.equal(again.trial, undefined);
});
const stale = await look({ ...again, quotaCheckAt: clock }, [{ ...good, observedAt: again.failedAt - 1 }]);
check('a reading older than the last refusal is no evidence', () => assert.ok(stale.park));
check('a release keeps a park that has an end and drops one without', () => {
  assert.equal(restorePark({ parkState: { reason: 'time-box', bounded: true, until: Date.now() + HOUR } })?.reason, 'time-box');
  assert.equal(restorePark({ parkState: { reason: 'out-of-memory', until: Number.MAX_SAFE_INTEGER } }), null);
});
check('auth park still requires manual revival', () => assert.match(parkDescription({ reason: 'auth', until: Number.MAX_SAFE_INTEGER }), /manual revival/));
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
