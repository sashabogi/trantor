import { serviceSpec } from "../service-catalog.mjs";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { stableNodeExec } from '../launch-node.mjs';
import { reloadLaunchAgent, programArgumentsXml, serviceLauncherPath, writeServiceLauncher } from '../launchd.mjs';
import { busDir } from '../project.mjs';
import { runCommand } from './processes.mjs';
import { REVIEW_LOG, readObservations } from './runtime.mjs';

export const GUARDIAN_LABEL = serviceSpec('guardian').label;
export const GUARDIAN_UNIT = serviceSpec('guardian').units[0];
export const GUARDIAN_LAUNCHER = 'trantor-resource-guardian';
const SCRIPT = fileURLToPath(new URL('../../bin/resource-guardian.mjs', import.meta.url));
const xml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);
const unitQuote = value => {
  if (/[\r\n\0]/.test(value)) throw new Error('invalid systemd value');
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
};

// #15497: launchd execs a NAMED launcher script (<bus>/launchers/trantor-resource-guardian)
// instead of `bash -c`, so macOS Login Items shows the guardian by name, not a "bash" row. The
// resolver body lives in the script; node still resolves at exec time against the PATH written here.
/** What the trantor-resource-guardian launcher runs, node resolved at exec time. */
export const guardianLauncherBody = ({ hub = '', duty = 'claude:trantor-duty', script = SCRIPT } = {}) => stableNodeExec(script, ['run', '--hub', hub, '--duty', duty]);

export function guardianPlist({ bus, home, path = process.env.PATH, launcher = serviceLauncherPath(bus, GUARDIAN_LAUNCHER) }) {
  const env = { HOME: home, AGENT_BUS_DIR: bus, PATH: path || '/usr/local/bin:/usr/bin:/bin' };
  return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${GUARDIAN_LABEL}</string>
${programArgumentsXml(launcher)}
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join('')}</dict>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>${xml(join(bus, 'resource-guardian.log'))}</string>
<key>StandardErrorPath</key><string>${xml(join(bus, 'resource-guardian.log'))}</string>
</dict></plist>\n`;
}

export function guardianSystemd({ bus, home, script = SCRIPT, path = process.env.PATH, hub = '', duty = 'claude:trantor-duty', system = false }) {
  // A launcher file preserves shell newlines and comments without systemd's ExecStart expansion.
  const launcher = join(bus, 'resource-guardian-launch.sh');
  const environment = { HOME: home, AGENT_BUS_DIR: bus, PATH: path || '/usr/local/bin:/usr/bin:/bin' };
  const service = `[Unit]\nDescription=Trantor resource guardian\nAfter=network.target\n\n[Service]\nType=simple
ExecStart=/bin/bash ${unitQuote(launcher).replaceAll('$', '$$')}
${Object.entries(environment).map(([key, value]) => `Environment=${unitQuote(`${key}=${value}`)}`).join('\n')}
Restart=always
RestartSec=5
KillMode=control-group
\n[Install]\nWantedBy=${system ? 'multi-user.target' : 'default.target'}\n`;
  return { service, launcher, body: `#!/bin/bash\n${stableNodeExec(script, ['run', '--hub', hub, '--duty', duty])}\n` };
}

export function guardianStatus({ bus = busDir(), now = Date.now(), sampleMs = 5000 } = {}) {
  let state;
  try { state = JSON.parse(readFileSync(join(bus, 'resource-guardian-status.json'), 'utf8')); }
  catch (error) {
    return { ok: false, message: `resource guardian: ${error.code === 'ENOENT' ? 'not running' : 'state unreadable'}`, fix: 'trantor duty up' };
  }
  const fresh = now - state.ts < Math.max(30000, sampleMs * 3) && now >= state.ts;
  const mode = state.dryRun ? 'dry-run' : 'enforcing';
  const review = observationSummary(bus, now);
  const message = `resource guardian: ${fresh ? mode : 'stale'}; ${state.owned ?? 0} owned processes; ${state.pending ?? 0} stopping${state.error ? `; ${state.error}` : ''}${state.deliveryError ? `; ${state.deliveryError}` : ''}${review ? `; ${review}` : ''}`;
  return { ok: fresh && !state.error && !state.deliveryError, message, fix: 'trantor duty up', state };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** #15751: the dry-run review log in one line: how many observations in the last day, and the latest. */
export function observationSummary(bus, now = Date.now()) {
  const recent = readObservations(bus).filter(entry => now - entry.ts < DAY_MS);
  if (!recent.length) return '';
  const last = recent.at(-1);
  const minutes = Math.max(0, Math.round((now - last.ts) / 60000));
  return `dry-run review: ${recent.length} observation${recent.length === 1 ? '' : 's'} in 24h; last ${last.app} ${(last.bytes / 1024 ** 3).toFixed(2)} GiB, owner ${last.owner}, ${minutes} min ago (${REVIEW_LOG})`;
}

export function guardianService(cmd, { platform = process.platform, home = homedir(), bus = busDir(), uid = process.getuid?.() ?? 0,
  command = runCommand, reload = reloadLaunchAgent, unitDir, hub = '', duty = 'claude:trantor-duty', log = console.log } = {}) {
  if (cmd === 'status') { const status = guardianStatus({ bus }); log(status.message); return 0; }
  if (!['up', 'down'].includes(cmd)) return 0;
  if (!['darwin', 'linux'].includes(platform)) throw new Error(`guardian service unsupported on ${platform}`);
  if (platform === 'darwin') {
    const plist = join(home, 'Library', 'LaunchAgents', `${GUARDIAN_LABEL}.plist`);
    const domain = `gui/${uid}`;
    if (cmd === 'down') {
      if (existsSync(plist)) command('launchctl', ['bootout', `${domain}/${GUARDIAN_LABEL}`]);
      rmSync(plist, { force: true });
    } else {
      mkdirSync(bus, { recursive: true }); mkdirSync(dirname(plist), { recursive: true });
      // #15497: named launcher so Login Items shows "trantor-resource-guardian", not "bash".
      writeServiceLauncher({ bus, name: GUARDIAN_LAUNCHER, body: guardianLauncherBody({ hub, duty }) });
      writeFileSync(plist, guardianPlist({ bus, home }), { mode: 0o600 });
      const result = reload({ label: GUARDIAN_LABEL, plist, domain });
      if (!result.ok) throw new Error(result.error);
    }
  } else {
    const system = uid === 0;
    const scope = system ? [] : ['--user'];
    const file = join(unitDir || (system ? '/etc/systemd/system' : join(home, '.config/systemd/user')), GUARDIAN_UNIT);
    if (cmd === 'down') {
      command('systemctl', [...scope, 'disable', '--now', GUARDIAN_UNIT]); rmSync(file, { force: true });
    } else {
      const unit = guardianSystemd({ bus, home, hub, duty, system });
      mkdirSync(bus, { recursive: true }); mkdirSync(dirname(file), { recursive: true });
      writeFileSync(unit.launcher, unit.body, { mode: 0o700 });
      writeFileSync(file, unit.service, { mode: 0o600 });
      command('systemctl', [...scope, 'daemon-reload']);
      command('systemctl', [...scope, 'enable', '--now', GUARDIAN_UNIT]);
    }
  }
  if (cmd === 'down') rmSync(join(bus, 'resource-guardian-status.json'), { force: true });
  log(`resource guardian ${cmd === 'up' ? 'installed (dry-run by default)' : 'stopped'}`);
  return 0;
}
