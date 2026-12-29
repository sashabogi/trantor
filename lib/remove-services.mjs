import { existsSync, readFileSync, readdirSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SERVICE_CATALOG } from './service-catalog.mjs';

export function installedServices({ home, platform, systemDir = '/etc/systemd/system', daemonDir = '/Library/LaunchDaemons', execute }) {
  const found = [];
  function add(spec, path, kind, name, scope) {
    if (!existsSync(path) || !lstatSync(path).isFile()) return;
    const contents = readFileSync(path, 'utf8');
    if (!spec.matches.some(marker => {
      const start = contents.indexOf(marker);
      return start >= 0 && /[\s"'<>;&]|^$/.test(contents.slice(start + marker.length, start + marker.length + 1));
    })) return;
    found.push({ spec, path, kind, name, scope });
  }
  for (const spec of SERVICE_CATALOG) {
    if (platform === 'darwin' && spec.label) {
      if (spec.daemon) {
        const prefix = spec.label.split('{account}')[0];
        for (const file of existsSync(daemonDir) ? readdirSync(daemonDir) : []) {
          if (file.startsWith(prefix) && /^[a-zA-Z0-9_-]+\.plist$/.test(file.slice(prefix.length))) add(spec, join(daemonDir, file), 'launchd', file.slice(0, -6), 'system');
        }
      } else add(spec, join(home, 'Library/LaunchAgents', `${spec.label}.plist`), 'launchd', spec.label, 'user');
    }
    if (platform === 'linux') for (const unit of spec.units || []) {
      if (spec.scope !== 'system') add(spec, join(home, '.config/systemd/user', unit), 'systemd', unit, 'user');
      if (spec.scope !== 'user') add(spec, join(systemDir, unit), 'systemd', unit, 'system');
    }
  }
  if (platform === 'linux') {
    let cron = '';
    try { cron = String(execute('crontab', ['-l'])); }
    catch (error) { if (error.code !== 'ENOENT' && !/no crontab/i.test(String(error.stderr))) throw new Error('Cannot inspect crontab; no services removed.'); }
    for (const spec of SERVICE_CATALOG.filter(row => row.cron)) {
      const line = `${spec.cron} ${join(home, spec.cronCommand)} > ${join(home, spec.cronLog)} 2>&1`;
      if (cron.split('\n').includes(line)) found.push({ spec, kind: 'cron', name: line, cron, path: 'weekly scrooge-capabilities cron entry' });
    }
  }
  const supervisors = ['machine', 'duty', 'seats'];
  return found.sort((a, b) => Number(!supervisors.includes(a.spec.id)) - Number(!supervisors.includes(b.spec.id)));
}

const quote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
export function removeServices(services, { execute, remove = rmSync }) {
  const scopes = new Set(), failures = [];
  for (const service of services) {
    let stopped = false;
    const target = `${service.scope === 'system' ? 'system' : `gui/${process.getuid()}`}/${service.name}`;
    try {
      if (service.kind === 'launchd') {
        try { execute('launchctl', ['bootout', target]); }
        catch (error) { if (!/Could not find service|No such process/i.test(String(error.stderr))) throw error; }
      } else if (service.kind === 'systemd') {
        execute('systemctl', [...(service.scope === 'user' ? ['--user'] : []), 'disable', '--now', service.name]);
        scopes.add(service.scope);
      }
      stopped = true;
      if (service.kind === 'cron') execute('crontab', ['-'], { input: service.cron.split('\n').filter(line => line !== service.name).join('\n') });
      else remove(service.path);
    } catch {
      const rm = `rm -f -- ${quote(service.path)}`;
      const stop = service.kind === 'launchd' ? `launchctl bootout ${quote(target)}`
        : `systemctl ${service.scope === 'user' ? '--user ' : ''}disable --now ${quote(service.name)}`;
      const command = stopped ? rm : `${stop} && ${rm}`;
      const fix = service.kind === 'cron' ? 'crontab -e' : service.scope === 'system' ? `sudo sh -c ${quote(command)}` : command;
      failures.push(`Cannot ${stopped ? 'remove' : 'stop'} ${service.path}; package kept. Run: ${fix}`);
    }
  }
  for (const scope of scopes) {
    try { execute('systemctl', [...(scope === 'user' ? ['--user'] : []), 'daemon-reload']); }
    catch { failures.push(`Service reload failed; package kept. Run: ${scope === 'system' ? 'sudo systemctl' : 'systemctl --user'} daemon-reload`); }
  }
  return failures;
}
