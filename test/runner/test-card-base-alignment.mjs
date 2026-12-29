// #18896: the real runner and Git, with only the hub and provider CLIs replaced.
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { installSystemdStub } from '../lib/systemd-stub.mjs';
import { drillEnv } from '../drill-env.mjs';
import { whileRunning, morePolls, stopRunner } from '../lib/drill-waits.mjs';

let passed = 0, failed = 0;
const check = (name, value) => { console.log(`${value ? 'PASS' : 'FAIL'} ${name}`); value ? passed++ : failed++; };
const read = path => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=drill', '-c', 'user.email=drill@example.test', ...args],
  { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000 }).trim();
// Each sequential runner installs exit/signal cleanup; keep one active child to reap.
let activeRunner = null;
const cleanup = () => { if (activeRunner && activeRunner.exitCode === null && activeRunner.signalCode === null) activeRunner.kill('SIGKILL'); };
process.once('exit', cleanup);
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => { cleanup(); process.exit(1); });
const root = mkdtempSync(resolve('.agent-bus-out/card-base-'));
async function scenario(program, mode) {
  if (process.env.CARD_BASE_MODES && !process.env.CARD_BASE_MODES.split(',').includes(mode)) return;
  const label = `${program}/${mode}`, home = join(root, program, mode), repo = join(home, 'main');
  const project = 'card-base', seat = join(home, '.agent-bus/worktrees', project, 'worker');
  mkdirSync(repo, { recursive: true });
  git(repo, 'init', '-qb', 'main');
  git(repo, 'commit', '--allow-empty', '-qm', 'initial');
  git(repo, 'worktree', 'add', '-b', 'seat/worker', seat);
  writeFileSync(join(seat, 'iphone.txt'), 'iPhone work to preserve\n');
  git(seat, 'add', 'iphone.txt');
  git(seat, 'commit', '-qm', mode === 'trailer-done' ? 'iPhone work\n\nCard: #18895' : mode === 'no-card' ? 'iPhone work' : 'iPhone work #18895');
  if (mode === 'mixed') {
    writeFileSync(join(seat, 'open.txt'), 'unfinished work\n');
    git(seat, 'add', 'open.txt');
    git(seat, 'commit', '-qm', 'Open work #18879');
  }
  const tip = git(seat, 'rev-parse', 'HEAD');
  if (mode === 'cherry') {
    writeFileSync(join(repo, 'iphone.txt'), 'iPhone work to preserve\n');
    git(repo, 'add', 'iphone.txt');
    git(repo, 'commit', '-qm', 'Equivalent patch with a different subject');
  }
  if (['squashed-done', 'squashed-testing', 'mixed', 'trailer-done'].includes(mode)) {
    writeFileSync(join(repo, 'iphone.txt'), 'iPhone work to preserve\nplus integrated changes\n');
    git(repo, 'add', 'iphone.txt');
    git(repo, 'commit', '-qm', 'Squashed integration');
  }
  git(repo, 'commit', '--allow-empty', '-qm', 'main advanced');
  const main = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'remote', 'add', 'origin', repo);
  git(repo, 'checkout', '-qb', 'contract-base');
  git(repo, 'commit', '--allow-empty', '-qm', 'contract base on another branch');
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  if (mode === 'clean') git(seat, 'reset', '--hard', main);
  const ghost = '0123456789012345678901234567890123456789';
  const notes = ['no-base', 'answer', 'clean', 'squashed-done', 'squashed-testing', 'mixed', 'trailer-done', 'cherry', 'no-card', 'unknown'].includes(mode) ? [] : [
    { by: 'sender:card-base', text: `base: ${main}\nolder contract` },
    { by: mode === 'orchestrator' ? 'lead:card-base' : 'sender:card-base', text: `base: ${mode === 'missing' ? ghost : base}\nBuild from here.` },
    { by: 'worker:card-base', text: `base: ${main}\nseat note must not override` },
  ];
  if (mode === 'untrusted') notes.splice(0, 2);
  const log = join(home, 'starts'), fakebin = join(home, 'bin');
  installSystemdStub(fakebin);
  symlinkSync(process.execPath, join(fakebin, 'node'));
  for (const cli of ['codex', 'claude', 'kimi', 'opencode', 'dsh', 'gemini', ...(program === 'gemini' ? [] : ['agy'])]) writeFileSync(join(fakebin, cli),
    '#!/bin/sh\nif grep -q "NEW BUS MESSAGE" "$HOME/.agent-bus/turn-worker-card-base.txt"; then\n basename "$0" >> "$ALIGN_TEST_LOG.cli"\n git rev-parse HEAD >> "$ALIGN_TEST_LOG"\nfi\necho "fixture completed"\n', { mode: 0o755 });
  // Never let a test call the host terminal manager.
  writeFileSync(join(fakebin, 'herdr'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  let delivered = false, polls = 0, answer = null;
  const sends = [], moves = [];
  let cardReads = 0, failedCardReads = 0;
  const hub = http.createServer((req, res) => {
    let raw = ''; req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const path = new URL(req.url, 'http://fixture').pathname;
      let result = { ok: true };
      if (path === '/inbox') result = { messages: [], cursor: 0 };
      if (path === '/lessons') result = { lessons: [] };
      if (path === '/peers') result = { peers: [{ session: 'lead:card-base', project, lead: true, kind: 'orch' }] };
      if (path === '/card') {
        if (mode === 'deleted') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); return; }
        if (mode === 'unsupported') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}'); return; }
        const id = Number(new URL(req.url, 'http://fixture').searchParams.get('id'));
        if (id === 18896) cardReads++;
        // Fail both binding and fallback reads for one attempt, or keep the hub unavailable.
        if (['retry', 'unavailable'].includes(mode) && id === 18896 && (mode === 'unavailable' || (cardReads >= 2 && cardReads <= 3))) {
          failedCardReads++;
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'hub starting' })); return;
        }
        result = id === 18896
          ? { task: { id, title: 'Align card base', status: 'doing', assignee: 'worker:card-base', log: notes } }
          : mode === 'unknown' ? { error: 'unavailable' }
          : { task: { id, status: ['squashed-done', 'mixed', 'trailer-done'].includes(mode) && id === 18895 ? 'done' : 'testing' } };
      }
      if (path === '/task/update') moves.push(JSON.parse(raw));
      if (path === '/send') { sends.push(JSON.parse(raw)); result = { ok: true, id: 100 + sends.length }; }
      if (path === '/poll') {
        polls++;
        result = { messages: delivered ? [] : [{ id: 1, ts: Date.now(), from: 'sender:card-base', to: 'worker:card-base',
          text: `Contract #18896: the contract is the note on the card.${mode === 'explicit' ? `\nbase: ${tip}` : ''}` }], cursor: 1 };
        if (answer) { result = { messages: [answer], cursor: answer.id }; answer = null; }
        delivered = true;
      }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
    });
  });
  await new Promise(done => hub.listen(0, '127.0.0.1', done));
  const runner = activeRunner = spawn(process.execPath, [resolve('bin/crew-runner.mjs'), program, seat], {
    cwd: resolve('.'), stdio: ['ignore', 'pipe', 'pipe'], env: drillEnv({ HOME: home, RELAY_PROJECT: project,
      CREW_PERSONA: 'worker', RELAY_URL: `http://127.0.0.1:${hub.address().port}`, PATH: `${fakebin}:/usr/bin:/bin`, GEMINI_API_KEY: "fixture-not-a-credential",
      ALIGN_TEST_LOG: log, CREW_KICKOFF: '', TRANTOR_RETRY_MS: '20,20' }),
  });
  let output = ''; runner.stdout.on('data', chunk => { output += chunk; }); runner.stderr.on('data', chunk => { output += chunk; });
  try {
    await whileRunning(runner, () => read(log) || sends.some(s => s.kind === 'ask' || /^cannot resolve base/.test(s.text || '')),
      `${label}: CLI or question/refusal`, () => output);
    if (['no-base', 'answer', 'untrusted', 'squashed-testing', 'mixed', 'no-card', 'unknown', 'unavailable'].includes(mode)) {
      await morePolls(runner, () => polls, 3);
      check(`${label}: no CLI starts`, !read(log));
      check(`${label}: iPhone branch remains at its original tip`, git(seat, 'rev-parse', 'HEAD') === tip);
      check(`${label}: one threaded relay ask to sender`, sends.filter(s => s.kind === 'ask').length === 1
        && sends.some(s => s.kind === 'ask' && s.to === 'sender:card-base' && s.re === 1 && /#18896/.test(s.text)));
      check(`${label}: no harvest move without a base`, git(seat, 'for-each-ref', '--format=%(refname)', 'refs/heads/harvest') === '');
      const saved = JSON.parse(read(join(home, '.agent-bus/seat-state-worker-card-base.json')));
      check(`${label}: question and original contract persist`, saved.ask?.id > 0 && saved.wake.some(m => m.id === 1) && saved.card === 0);
      if (mode === 'unavailable') check(`${label}: persistent lookup failure asks after one retry`, failedCardReads >= 4 && sends.some(s => s.kind === 'ask' && /after a retry/.test(s.text)));
      if (mode === 'mixed') check(`${label}: question names only the unfinished card`, sends.some(s => s.kind === 'ask' && /#18879/.test(s.text) && !/#18895/.test(s.text)));
      if (mode === 'squashed-testing') check(`${label}: question names unfinished card`, sends.some(s => s.kind === 'ask' && /#18895/.test(s.text)));
      if (mode === 'answer' || mode === 'unavailable') {
        notes.push({ by: 'sender:card-base', text: `base: ${base}` });
        answer = { id: 500, ts: Date.now(), from: 'lead:card-base', to: 'worker:card-base', re: saved.ask.id,
          text: mode === 'unavailable' ? `Continue.\nbase: ${base}` : 'The base is now in the card note. Continue.' };
        await whileRunning(runner, () => read(log), `${label}: answer starts the held contract`, () => output);
        check(`${label}: answer uses newly stated card base`, read(log).trim() === base);
        check(`${label}: held contract resumes without another ask`, sends.filter(s => s.kind === 'ask').length === 1);
      }
    } else if (['deleted', 'unsupported'].includes(mode)) {
      check(`${label}: missing card starts an unbound turn on the existing branch`, read(log).trim() === tip);
      check(`${label}: missing card never aligns or harvests the seat`, git(seat, 'rev-parse', 'HEAD') === tip
        && git(seat, 'for-each-ref', '--format=%(refname)', 'refs/heads/harvest') === '');
      check(`${label}: model is told to resolve its own card`, output.includes('no card binding'));
    } else if (mode === 'missing') {
      check(`${label}: unresolved card base blocks without CLI`, !read(log) && moves.some(m => m.status === 'blocked'));
      check(`${label}: sender told exact missing base`, sends.some(s => s.to === 'sender:card-base' && s.text.startsWith(`cannot resolve base ${ghost}`)));
      check(`${label}: branch retained`, git(seat, 'rev-parse', 'HEAD') === tip);
    } else {
      const expected = mode === 'explicit' ? tip : ['clean', 'squashed-done', 'trailer-done', 'cherry'].includes(mode) ? main : base;
      check(`${label}: CLI starts at selected base`, read(log).trim() === expected);
      const cli = ['deepseek', 'openrouter'].includes(program) ? 'opencode' : program;
      check(`${label}: expected CLI executed`, read(`${log}.cli`).trim() === cli);
      check(`${label}: seat branch is at selected base`, git(seat, 'rev-parse', 'HEAD') === expected);
      check(`${label}: no question for arrived work or a stated base`, !sends.some(s => s.kind === 'ask'));
      if (mode === 'trailer-done') check(`${label}: old work preserved under harvest`, git(seat, 'for-each-ref', '--format=%(objectname)', 'refs/heads/harvest').split('\n').includes(tip));
      if (mode === 'retry') check(`${label}: failed card read retried without losing contract`, failedCardReads === 2 && cardReads >= 3 && output.includes('card read failed; retrying'));
      if (['card-only', 'orchestrator', 'squashed-done'].includes(mode)) check(`${label}: old iPhone work preserved under harvest`,
        git(seat, 'for-each-ref', '--format=%(objectname)', 'refs/heads/harvest/18895') === tip);
    }
  } finally {
    await stopRunner(runner); activeRunner = null; hub.closeAllConnections(); await new Promise(done => hub.close(done));
  }
}
try {
  for (const program of (process.env.CARD_BASE_PROGRAMS || 'codex,claude,kimi,opencode,deepseek,openrouter,dsh,gemini,agy').split(',')) {
    for (const mode of ['card-only', 'no-base']) await scenario(program, mode);
  }
  for (const mode of ['orchestrator', 'explicit', 'untrusted', 'missing', 'clean', 'answer', 'squashed-done', 'squashed-testing', 'mixed', 'trailer-done', 'cherry', 'no-card', 'unknown', 'retry', 'unavailable', 'deleted', 'unsupported']) await scenario('codex', mode);
} finally { rmSync(root, { recursive: true, force: true }); }
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
