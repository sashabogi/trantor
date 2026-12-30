import { existsSync, readFileSync, writeFileSync, rmSync, lstatSync, readlinkSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';

import { pluginRemovalLines, removePlugin, graftOwned } from './remove-plugin.mjs';
import { installedServices, removeServices } from './remove-services.mjs';
import { assertNoSessions } from './uninstall-sessions.mjs';
const commands = ['scrooge', 'scrooge-diverge', 'scrooge-verify', 'scrooge-drift', 'scrooge-capabilities'];
const configs = ['.gemini/settings.json', '.kimi/mcp.json', '.kimi-code/mcp.json', '.config/opencode/opencode.json'];
export function removalPlan({ home = homedir(), platform = process.platform, purgeData = false, execute = executeDefault, ...options } = {}) {
  return [
    ...installedServices({ home, platform, execute, ...options }).map(service => `Stop and remove ${service.path}`),
    ...commands.map(command => `Remove Trantor's symlink ${home}/.local/bin/${command}`),
    `Remove installed templates from ${home}/.token-scrooge (keep edited registry, credentials and lessons)`,
    'Remove Trantor relay entries from Codex, Gemini, Kimi and OpenCode; remove the managed Codex AGENTS.md block',
    `Remove generated ${home}/.dsh/profiles/trantor and the wake launcher`,
    ...pluginRemovalLines(home),
    'Uninstall global npm packages @nanonets/graft and trantor',
    purgeData ? `DELETE all ${home}/.agent-bus and ${home}/.token-scrooge data, including boards and keys` : `Keep ${home}/.agent-bus boards, keys and other personal data`,
  ];
}
const read = path => existsSync(path) ? readFileSync(path, 'utf8') : '';
const edit = (path, change) => { if (existsSync(path)) { const before = read(path), after = change(before); if (after !== before) writeFileSync(path, after); } };
const executeDefault = (cmd, args, options = {}) => execFileSync(cmd, args, { timeout: 60000, stdio: 'pipe', ...options });
export async function removeSetup({ home = homedir(), platform = process.platform, purgeData = false, execute = executeDefault, ...options } = {}) {
  const failures = [];
  assertNoSessions({ home, ...options });
  const serviceFailures = removeServices(installedServices({ home, platform, execute, ...options }), { execute, remove: options.removeService });
  failures.push(...serviceFailures);
  for (const command of commands) {
    const path = join(home, '.local/bin', command);
    try { if (lstatSync(path).isSymbolicLink() && /\/(engine|token-scrooge|\.token-scrooge)\//.test(readlinkSync(path))) rmSync(path); } catch {}
  }
  const engine = join(home, '.token-scrooge');
  const baseline = read(join(engine, 'registry.template.json'));
  if (baseline && read(join(engine, 'registry.json')) === baseline) rmSync(join(engine, 'registry.json'), { force: true });
  for (const file of ['registry.template.json', 'lessons.seed.json', 'capabilities.seed.json', 'capabilities-refresh.log']) rmSync(join(engine, file), { force: true });
  try { rmdirSync(engine); } catch { /* retained personal data */ }
  edit(join(home, '.codex/AGENTS.md'), text => text.replace(/<!-- trantor:orchestrator-brief:start -->[\s\S]*?<!-- trantor:orchestrator-brief:end -->/g, ''));
  edit(join(home, '.codex/config.toml'), text => text.replace(/^\[mcp_servers\.relay\][\s\S]*?(?=^\[|$(?![\s\S]))/gm, block => block.includes('mcp.mjs') && /trantor|RELAY_AGENT/.test(block) ? '' : block).replace(/^# trantor — auto-registers[^\n]*\n# \(env is REFRESHED[^\n]*\n/gm, ''));
  for (const file of configs) edit(join(home, file), text => {
    try {
      const data = JSON.parse(text);
      const table = data.mcpServers || data.mcp;
      if (!table?.relay) return text;
      const command = JSON.stringify(table.relay.args || table.relay.command);
      if (!command?.includes('mcp.mjs') || !/trantor|RELAY_AGENT/.test(JSON.stringify(table.relay))) return text;
      delete table.relay;
      return JSON.stringify(data, null, 2) + '\n';
    } catch { failures.push(`${file}: comments or invalid JSON; remove the relay entry by hand`); return text; }
  });
  rmSync(join(home, '.dsh/profiles/trantor'), { recursive: true, force: true });
  if (!serviceFailures.length) for (const file of ['wake-setup.json', 'launchers/trantor-wake-nudge']) rmSync(join(home, '.agent-bus', file), { force: true });
  failures.push(...removePlugin(home));
  if (graftOwned(home)) {
    rmSync(join(home, '.graft'), { recursive: true, force: true });
    rmSync(join(home, '.agent-bus/setup-graft.json'), { force: true });
  }
  if (!serviceFailures.length) try { execute('npm', ['uninstall', '-g', '@nanonets/graft', 'trantor']); } catch { failures.push('Global package removal failed; run npm uninstall -g @nanonets/graft trantor'); }
  if (purgeData && !serviceFailures.length) for (const dir of ['.agent-bus', '.token-scrooge']) rmSync(join(home, dir), { recursive: true, force: true });
  return failures;
}
