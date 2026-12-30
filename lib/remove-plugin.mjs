// Remove the named Trantor add-on without asking Claude to rewrite personal settings.
import { existsSync, lstatSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { readJson, jsonEdit, atomicWrite } from './setup-check/files.mjs';
const plugin = 'trantor@trantor';
const rule = 'mcp__plugin_trantor_relay__*';
const official = entry => entry?.source?.source === 'github' && entry.source.repo === 'sashabogi/trantor';

function noLinks(home, path) {
  let current = home;
  for (const part of relative(home, path).split(sep)) {
    current = join(current, part);
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error(`${current}: symbolic link left untouched`);
  }
}
export function pluginRemoval(home) {
  const edits = [], directories = [], warnings = [];
  const settingsPath = join(home, '.claude/settings.json');
  const marketPath = join(home, '.claude/plugins/known_marketplaces.json');
  const installedPath = join(home, '.claude/plugins/installed_plugins.json');
  try {
    const settings = readJson(settingsPath), markets = readJson(marketPath), installed = readJson(installedPath);
    const edit = (file, keys) => {
      let entry = edits.find(e => e.file.path === file.path);
      if (!entry) { entry = { file, text: file.bytes?.toString() || '{}' }; edits.push(entry); }
      entry.text = jsonEdit(entry.text, keys, undefined);
    };
    const allow = settings.data.permissions?.allow;
    if (allow !== undefined && !Array.isArray(allow)) throw new Error(`${settingsPath}: permissions.allow is not an array; left untouched`);
    for (let i = (allow?.length || 0) - 1; i >= 0; i--) if (allow[i] === rule) edit(settings, ['permissions', 'allow', i]);
    const marketplace = markets.data.trantor || settings.data.extraKnownMarketplaces?.trantor;
    // A personal marketplace may share the name. Its settings and cache are not ours.
    const ours = !marketplace || official(marketplace);
    if (ours) {
      const entries = installed.data.plugins?.[plugin];
      if (entries !== undefined && !Array.isArray(entries)) throw new Error(`${installedPath}: invalid Trantor plugin entry; left untouched`);
      const shared = entries?.some(e => e.scope !== 'user');
      if (settings.data.enabledPlugins?.[plugin] !== undefined) edit(settings, ['enabledPlugins', plugin]);
      if (entries) {
        if (!shared) edit(installed, ['plugins', plugin]);
        else for (let i = entries.length - 1; i >= 0; i--) if (entries[i].scope === 'user') edit(installed, ['plugins', plugin, i]);
      }
      const others = Object.keys(installed.data.plugins || {}).some(k => k !== plugin && k.endsWith('@trantor'));
      if (!shared) directories.push(join(home, '.claude/plugins/cache/trantor/trantor'));
      if (!shared && !others) {
        if (official(settings.data.extraKnownMarketplaces?.trantor)) edit(settings, ['extraKnownMarketplaces', 'trantor']);
        if (official(markets.data.trantor)) edit(markets, ['trantor']);
        if (official(marketplace)) directories.push(join(home, '.claude/plugins/marketplaces/trantor'));
      } else warnings.push('Keep the Trantor marketplace and shared cache: other plugin installations still use them.');
    } else warnings.push('Keep the personal marketplace named trantor and its plugin files.');
    for (const path of directories) noLinks(home, path);
  } catch (error) {
    return { edits: [], directories: [], warnings: [], failures: [error.message] };
  }
  return { edits, directories, warnings, failures: [] };
}
export function removePlugin(home) {
  const plan = pluginRemoval(home);
  if (plan.failures.length) return plan.failures;
  try {
    for (const { file, text } of plan.edits) atomicWrite(file.target, text, file.mode);
    for (const path of plan.directories) rmSync(path, { recursive: true, force: true });
  } catch (error) { return [error.message]; }
  return [];
}
export function graftOwned(home) {
  try {
    const marker = readJson(join(home, '.agent-bus/setup-graft.json')).data;
    const path = join(home, '.graft');
    noLinks(home, path);
    return marker.version === 1 && marker.createdBy === 'trantor setup' && marker.path === path;
  } catch { return false; }
}
export function pluginRemovalLines(home) {
  const plan = pluginRemoval(home);
  return [
    `Remove ${rule} from ${home}/.claude/settings.json; keep personal permissions and formatting`,
    `Remove the Trantor plugin and official marketplace entries from ${home}/.claude/settings.json and ${home}/.claude/plugins/{installed_plugins,known_marketplaces}.json`,
    ...plan.directories.map(path => `Remove ${path}`),
    ...plan.warnings, ...plan.failures.map(error => `Keep Claude files: ${error}`),
    graftOwned(home) ? `Remove ${home}/.graft (created by Trantor setup)` : `Keep ${home}/.graft (no proof that Trantor created it)`,
  ];
}
