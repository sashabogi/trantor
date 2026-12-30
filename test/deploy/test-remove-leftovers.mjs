import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { removalPlan, removeSetup } from '../../lib/remove-setup.mjs';
import { checkSetup } from '../../lib/setup-check/index.mjs';
const out = resolve(import.meta.dirname, '../../.agent-bus-out');
mkdirSync(out, { recursive: true });
async function fixture(run) {
  const home = mkdtempSync(join(out, 'uninstall-'));
  const put = (path, value) => { mkdirSync(dirname(join(home, path)), { recursive: true }); writeFileSync(join(home, path), value); };
  const options = { home, platform: 'linux', systemDir: join(home, 'system'), daemonDir: join(home, 'daemons'), processes: () => [], execute: () => '' };
  try { await run({ home, put, options }); } finally { rmSync(home, { recursive: true, force: true }); }
}
test('uninstall previews and removes only Trantor settings and plugin files, preserving personal bytes and data', () => fixture(async ({ home, put, options }) => {
  const personal = '"personal": { "ordered": [3, 1], "text": "mine" }';
  put('.claude/settings.json', `{\r\n\t${personal},\r\n\t"permissions": {"allow": ["Bash(ls)", "mcp__plugin_trantor_relay__*", "Read"]},\r\n\t"enabledPlugins": {"personal@mine": true, "trantor@trantor": true},\r\n\t"extraKnownMarketplaces": {"mine":{"source":{"source":"github","repo":"me/mine"}},"trantor":{"source":{"source":"github","repo":"sashabogi/trantor"}}}\r\n}\r\n`);
  put('.claude/plugins/known_marketplaces.json', JSON.stringify({ mine: { source: { source: 'github', repo: 'me/mine' } }, trantor: { source: { source: 'github', repo: 'sashabogi/trantor' }, installLocation: join(home, '.claude/plugins/marketplaces/trantor') } }));
  put('.claude/plugins/installed_plugins.json', JSON.stringify({ version: 2, plugins: { 'personal@mine': [{ scope: 'user' }], 'trantor@trantor': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/trantor/trantor/1') }] } }));
  for (const path of ['.claude/plugins/cache/trantor/trantor/1/data', '.claude/plugins/marketplaces/trantor/data', '.claude/plugins/cache/mine/data', '.graft/personal', '.agent-bus/boards.json', '.agent-bus/keys/personal.json']) put(path, 'keep');
  const plan = removalPlan(options).join('\n');
  for (const word of ['mcp__plugin_trantor_relay__*', 'marketplaces/trantor', 'cache/trantor', '.graft']) assert.ok(plan.includes(word), word);
  assert.deepEqual(await removeSetup(options), []);
  const text = readFileSync(join(home, '.claude/settings.json'), 'utf8');
  assert.ok(text.includes(personal)); assert.ok(text.includes('\r\n\t')); assert.ok(text.endsWith('\r\n'));
  const settings = JSON.parse(text);
  assert.deepEqual(settings.permissions.allow, ['Bash(ls)', 'Read']); assert.deepEqual(settings.enabledPlugins, { 'personal@mine': true });
  assert.deepEqual(Object.keys(settings.extraKnownMarketplaces), ['mine']);
  for (const path of ['.claude/plugins/cache/trantor/trantor', '.claude/plugins/marketplaces/trantor']) assert.equal(existsSync(join(home, path)), false, path);
  for (const path of ['.claude/plugins/cache/mine/data', '.graft/personal', '.agent-bus/boards.json', '.agent-bus/keys/personal.json']) assert.equal(readFileSync(join(home, path), 'utf8'), 'keep');
}));
test('invalid settings are named and unchanged; personal marketplace and unowned Graft stay', () => fixture(async ({ home, put, options }) => {
  put('.claude/settings.json', '{broken'); put('.graft/mine', 'mine');
  put('.claude/plugins/known_marketplaces.json', '{"trantor":{"source":{"source":"github","repo":"me/personal"}}}');
  put('.claude/plugins/marketplaces/trantor/mine', 'mine');
  const failures = await removeSetup(options);
  assert.ok(failures.some(x => x.includes('.claude/settings.json')));
  assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), '{broken');
  assert.ok(existsSync(join(home, '.claude/plugins/marketplaces/trantor/mine')));
  assert.match(removalPlan(options).join('\n'), /Keep .*\.graft/);
}));
test('Graft state is removed only with setup provenance', () => fixture(async ({ home, put, options }) => {
  put('.graft/cache', 'generated'); put('.agent-bus/setup-graft.json', JSON.stringify({ version: 1, path: join(home, '.graft'), createdBy: 'trantor setup' }));
  assert.match(removalPlan(options).join('\n'), /Remove .*\.graft/);
  assert.deepEqual(await removeSetup(options), []); assert.equal(existsSync(join(home, '.graft')), false);
}));
test('Linux setup doctor does not put the macOS-only wake service in Needs fixing', () => fixture(async ({ options }) => {
  const report = await checkSetup({ ...options, found: { claude: '/stub/claude', herdr: '/stub/herdr' } });
  assert.equal(report.rows.some(row => row.id === 'wake' && row.group === 'needed'), false);
}));
test('shared plugin installations keep their cache and marketplace; personal same-name marketplace stays', () => fixture(async ({ home, put, options }) => {
  put('.claude/settings.json', '{"enabledPlugins":{"trantor@trantor":true},"extraKnownMarketplaces":{"trantor":{"source":{"source":"github","repo":"sashabogi/trantor"}}}}');
  put('.claude/plugins/installed_plugins.json', '{"plugins":{"trantor@trantor":[{"scope":"user"},{"scope":"project","projectPath":"/personal"}]}}');
  put('.claude/plugins/cache/trantor/trantor/1/data', 'shared');
  put('.claude/plugins/marketplaces/trantor/data', 'shared');
  assert.deepEqual(await removeSetup(options), []);
  assert.deepEqual(JSON.parse(readFileSync(join(home, '.claude/plugins/installed_plugins.json'))).plugins['trantor@trantor'], [{ scope: 'project', projectPath: '/personal' }]);
  assert.ok(existsSync(join(home, '.claude/plugins/cache/trantor/trantor/1/data')));
  assert.ok(existsSync(join(home, '.claude/plugins/marketplaces/trantor/data')));
  const personal = '{"extraKnownMarketplaces":{"trantor":{"source":{"source":"github","repo":"me/custom"}}},"enabledPlugins":{"trantor@trantor":true}}';
  put('.claude/settings.json', personal);
  assert.deepEqual(await removeSetup(options), []);
  assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), personal);
}));
test('duplicate JSON keys are left untouched and named', () => fixture(async ({ home, put, options }) => {
  const text = '{"permissions":{"allow":[]},"permissions":{"allow":["mcp__plugin_trantor_relay__*"]}}';
  put('.claude/settings.json', text);
  assert.ok((await removeSetup(options)).some(s => s.includes('.claude/settings.json')));
  assert.equal(readFileSync(join(home, '.claude/settings.json'), 'utf8'), text);
}));
