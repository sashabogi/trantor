#!/usr/bin/env node
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
const row = (type, extra = {}) => JSON.stringify({ type, ...extra });
const ended = row('system', { subtype: 'turn_duration' });
const active = row('assistant', { message: { content: [{ type: 'tool_use' }] } });

function drill(tail, status = 'working', { map = false, stale = false, newline = true, restart = false } = {}) {
  const dir = mkdtempSync(join(root, '.agent-bus-out/baton-idle-'));
  try {
    const bus = join(dir, 'bus'), bin = join(dir, 'bin'), project = join(dir, 'sample');
    for (const path of [bus, bin, project]) mkdirSync(path);
    const transcript = join(dir, 'session.jsonl');
    if (tail !== null) writeFileSync(transcript, tail + (newline ? '\n' : ''));
    const handoff = join(dir, 'handoff.json');
    writeFileSync(handoff, JSON.stringify(map ? {} : { session_id: 'current', transcript_path: stale ? join(dir, 'old.jsonl') : transcript, agent: 'claude' }));
    if (stale) writeFileSync(join(dir, 'old.jsonl'), ended + '\n');
    if (map || stale) writeFileSync(join(bus, 'orch-sessions.txt'), `sample\tcurrent\tclaude\t${transcript}\n`);
    const marker = join(dir, 'reopened');
    writeFileSync(join(bin, 'herdr'), `#!/usr/bin/env node\n${restart ? `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(transcript)}, process.argv[2] === 'pane' ? ${JSON.stringify(active + '\n')} : '');` : ''}\nconsole.log(JSON.stringify(process.argv[2] === 'agent' ? {result:{agent:{agent_status:${JSON.stringify(status)}}}} : {result:{process_info:{}}}));\n`, { mode: 0o755 });
    const reopen = join(dir, 'reopen.mjs');
    writeFileSync(reopen, `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'yes'); process.exit(7);`);
    const result = spawnSync(process.execPath, [join(root, 'bin/baton-pane.mjs'), '--project', project, '--handoff', handoff, '--pane', 'fixture-pane'], {
      cwd: root, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, HOME: dir, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus, PATH: `${bin}:${process.env.PATH}`, TRANTOR_BATON_IDLE_DEADLINE_S: '0.01', TRANTOR_BATON_AGENT_DROP_MS: '1', TRANTOR_BATON_REOPEN: `${process.execPath} ${reopen}` },
    });
    assert.equal(result.error, undefined);
    return { reopened: existsSync(marker), log: readFileSync(join(bus, 'logs/baton-pane-sample.log'), 'utf8') };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('completed session overrides stale herdr working', () => assert.equal(drill(`${active}\n${ended}`).reopened, true));
test('manual handoff uses the registered session transcript', () => assert.equal(drill(ended, 'working', { map: true }).reopened, true));
test('new turn after a boundary must not be interrupted even if herdr says idle', () => assert.equal(drill(`${ended}\n${active}`, 'idle').reopened, false));
test('Stop hook bookkeeping is not a completed turn', () => assert.equal(drill(`${active}\n${row('system', { subtype: 'stop_hook_summary' })}`).reopened, false));
test('missing transcript retains working gate', () => assert.equal(drill(null).reopened, false));
test('local commands and sidechain activity leave a completed turn idle', () => assert.equal(drill([ended, row('user', { message: { content: '<command-name>/model</command-name>' } }), row('assistant', { isSidechain: true })].join('\n')).reopened, true));

test('current registration outranks a stale completed handoff', () => assert.equal(drill(active, 'working', { stale: true }).reopened, false));
test('partial new prompt cannot expose an older boundary', () => assert.equal(drill(`${ended}\n{"type":"user"`, 'idle', { newline: false }).reopened, false));
test('unreadable transcript preserves legacy idle fallback', () => assert.equal(drill(null, 'idle').reopened, true));
test('bounded tail still reads the final boundary after a huge tool result', () => assert.equal(drill(`${row('user', { message: { content: 'x'.repeat(100000) } })}\n${ended}`).reopened, true));
const finished = row('assistant', { message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } });
const interrupted = row('user', { message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
for (const [name, tail] of [['finished', finished], ['interrupted', interrupted]]) {
  test(`a ${name} turn without a boundary row follows herdr`, () => {
    assert.equal(drill(tail, 'idle').reopened, true);
    assert.equal(drill(tail, 'working').reopened, false);
  });
}
const ago = ms => ({ timestamp: new Date(Date.now() - ms).toISOString() });
const summary = (extra = {}) => row('system', { subtype: 'stop_hook_summary', hookErrors: [], preventedContinuation: false, ...extra });
test('Stop hooks that let the turn go end it', () => assert.equal(drill(`${finished}\n${summary()}`).reopened, true));
test('a Stop hook that objects does not end the turn', () => assert.equal(drill(`${finished}\n${summary({ hookErrors: ['more to do'] })}`).reopened, false));
for (const [name, next] of [['a hidden prompt', row('user', { isMeta: true, message: { content: 'wake' } })], ['a queued message', row('queue-operation', { operation: 'enqueue' })]]) {
  test(`${name} after the Stop hooks may be a new turn`, () => assert.equal(drill(`${finished}\n${summary()}\n${next}`).reopened, false));
}
for (const [name, type, message] of [['finished', 'assistant', JSON.parse(finished).message], ['interrupted', 'user', JSON.parse(interrupted).message]]) {
  test(`a ${name} turn is over once nothing follows it for a minute`, () => {
    assert.equal(drill(row(type, { message, ...ago(90_000) })).reopened, true);
    assert.equal(drill(row(type, { message, ...ago(10_000) })).reopened, false);
  });
}
test('new work during process lookup closes the gate again', () => assert.equal(drill(ended, 'working', { restart: true }).reopened, false));
