import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { excludeGraftLocally } from '../../bin/crew/open.mjs';
const root = new URL('../../', import.meta.url).pathname;
test('connect scopes the global Codex brief and preserves personal instructions', () => {
  const home = join(process.env.HOME, 'connect'), bin = join(home, 'bin');
  mkdirSync(join(home, '.codex'), { recursive: true }); mkdirSync(bin);
  writeFileSync(join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(home, '.codex/AGENTS.md'), 'My personal instructions.\n');
  const r = spawnSync(process.execPath, [join(root, 'bin/connect.mjs')], { cwd: home, env: { ...process.env, HOME: home, PATH: `${bin}:/usr/bin:/bin` }, encoding: 'utf8', timeout: 8000 });
  assert.equal(r.status, 0, r.stderr);
  const text = readFileSync(join(home, '.codex/AGENTS.md'), 'utf8');
  assert.match(text, /My personal instructions/);
  assert.match(text, /only.*\.trantor\/project\.json/i);
  assert.match(text, /otherwise ignore this entire block/i);
});
test('opening hides both Graft artifacts even when graft is already excluded', () => {
  const dir = join(process.env.HOME, 'project'); mkdirSync(dir);
  assert.equal(spawnSync('git', ['init', '-q', dir]).status, 0);
  writeFileSync(join(dir, '.git/info/exclude'), 'graft/\n');
  excludeGraftLocally(dir);
  writeFileSync(join(dir, '.ignore'), 'graft/\n');
  assert.equal(spawnSync('git', ['-C', dir, 'check-ignore', '.ignore']).status, 0);
  excludeGraftLocally(dir);
  assert.equal(readFileSync(join(dir, '.git/info/exclude'), 'utf8').match(/^\.ignore$/gm)?.length, 1);
});

test('missing and disabled Claude plugins give both commands; enabled plugins do not', async () => {
  const { missingClaudePlugin } = await import('../../bin/crew/open.mjs');
  const home = join(process.env.HOME, 'plugin'); mkdirSync(join(home, '.claude'), { recursive: true });
  assert.match(missingClaudePlugin(home), /marketplace add.*\n.*plugin install/s);
  writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'trantor@trantor': false } }));
  assert.match(missingClaudePlugin(home), /disabled/);
  writeFileSync(join(home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'trantor@trantor': true } }));
  assert.match(missingClaudePlugin(home), /missing/);
  const installPath = join(home, 'cache');
  mkdirSync(join(installPath, '.claude-plugin'), { recursive: true });
  writeFileSync(join(installPath, '.claude-plugin/plugin.json'), '{}');
  mkdirSync(join(home, '.claude/plugins'), { recursive: true });
  writeFileSync(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ plugins: { 'trantor@trantor': [{ installPath }] } }));
  assert.equal(missingClaudePlugin(home), '');
});
