import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { setupMachine } from '../../lib/machine-setup/setup.mjs';
import { PREFIX, pathScript, supervisorScript, verifyLoginScript } from '../../lib/machine-setup/scripts.mjs';
import { runCommand } from '../../lib/machine-setup/transport.mjs';

export async function checkMachinePrefix(parent) {
  const home = join(parent, 'prefix-home'), local = join(home, '.local');
  const managed = join(local, 'share/trantor-machine'), node = join(managed, 'node');
  const bus = join(home, '.agent-bus'), version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url))).version;
  for (const path of [home, join(local, 'bin'), join(node, 'bin'), bus]) mkdirSync(path, { recursive: true });
  const env = { ...process.env, HOME: home, SHELL: '/bin/sh', AGENT_BUS_DIR: bus,
    npm_config_cache: join(home, '.cache/npm'), npm_config_userconfig: join(home, '.npmrc'), npm_config_globalconfig: join(home, 'global-npmrc') };
  delete env.npm_config_prefix;
  const run = (command, args, options = {}) => runCommand(command, args, { env, cwd: home, timeout: 30_000, ...options });
  const sh = script => run('/bin/sh', ['-s'], { input: script });
  symlinkSync(process.execPath, join(node, 'bin/node'));
  const npm = await run('/bin/sh', ['-c', 'command -v npm']);
  symlinkSync(npm, join(node, 'bin/npm'));
  async function archive(name, release) {
    const source = join(home, `${name}-${release}`); mkdirSync(source);
    writeFileSync(join(source, 'package.json'), JSON.stringify({ name, version: release, bin: { [name]: 'cli.js' } }));
    writeFileSync(join(source, 'cli.js'), `#!/usr/bin/env node\nconsole.log(process.argv.includes('--version') ? '${release}' : JSON.stringify({machine:'fixture'}));\n`, { mode: 0o755 });
    const packed = JSON.parse(await run(npm, ['pack', '--ignore-scripts', '--json'], { cwd: source }));
    return join(source, packed[0].filename);
  }
  const old = await archive('trantor', '0.0.1'), fresh = await archive('trantor', version);
  const install = (prefix, pkg) => run(npm, ['install', '-g', '--prefix', prefix, '--ignore-scripts', '--no-audit', '--no-fund', pkg]);
  await install(node, old); await install(local, fresh);
  const keep = await archive('keep-fixture', '1.0.0'); await install(node, keep);
  const oldLine = 'export PATH="$HOME/.local/share/trantor-machine/node/bin:$HOME/.local/bin:$PATH"';
  const own = '# personal setting\nexport PERSONAL_SETTING=preserved\n';
  for (const name of ['.profile', '.bash_profile', '.bashrc', '.zprofile', '.zshenv']) writeFileSync(join(home, name), oldLine + '\n' + own);
  assert.equal(await run('/bin/sh', ['-lc', 'trantor --version']), '0.0.1', 'fixture reproduces the hidden old copy');
  for (const binary of ['claude', 'codex', 'kimi']) {
    for (const prefix of [local, node]) writeFileSync(join(prefix, 'bin', binary), `#!/bin/sh\necho ${prefix === local ? 'new' : 'old'}\n`, { mode: 0o755 });
  }
  await sh(pathScript);
  const shellPrefix = await run('/bin/sh', ['-lc', 'printf "%s" "$npm_config_prefix"']);
  assert.equal(shellPrefix, local, 'login shells must export the same npm prefix as setup');
  for (const name of ['.profile', '.bash_profile', '.bashrc', '.zprofile', '.zshenv']) {
    const content = readFileSync(join(home, name), 'utf8');
    assert(content.includes(own), 'personal lines survive migration');
    assert.equal(content.split('\n').filter(line => line.includes('trantor-machine/node/bin')).length, 1);
  }
  assert.equal(await sh(pathScript), 'unchanged');
  const id = '11111111-1111-4111-8111-111111111111';
  mkdirSync(join(bus, 'machine-ssh', id), { recursive: true });
  writeFileSync(join(bus, 'machine-ssh', id, 'config'), 'Host fixture\n', { mode: 0o600 });
  const config = { machines: { fixture: { ssh: 'agents@fixture', join: { id } } } };
  writeFileSync(join(bus, 'config.json'), JSON.stringify(config));
  const bytes = readFileSync(fresh);
  writeFileSync(join(managed, 'trantor.sha256'), createHash('sha256').update(bytes).digest('hex'));
  const deps = { config, env, pack: async () => bytes,
    run: async (command, args, options) => {
      assert.equal(command, 'ssh');
      return run('/bin/sh', options.input instanceof Buffer ? ['-c', args.at(-1)] : ['-s'], { input: options.input });
    },
  };
  const setup = () => setupMachine('fixture', { steps: ['trantor'] }, deps);
  writeFileSync(join(home, '.profile'), oldLine + '\n' + own);
  const result = await setup(); assert.equal(result.ok, true, JSON.stringify(result));
  assert(!existsSync(join(node, 'lib/node_modules/trantor')), 'cleanup also runs on an otherwise unchanged installation');
  assert(!existsSync(join(node, 'bin/trantor')));
  assert(existsSync(join(node, 'lib/node_modules/keep-fixture')), 'cleanup leaves unrelated packages alone');
  assert.equal(await run('/bin/sh', ['-lc', 'trantor --version']), version);
  for (const binary of ['claude', 'codex', 'kimi']) assert.equal(await run('/bin/sh', ['-lc', `${binary} --version`]), 'new');
  await run('/bin/sh', ['-lc', 'npm install -g --ignore-scripts --no-audit --no-fund "$FIXTURE_PACKAGE"'], { env: { ...env, FIXTURE_PACKAGE: fresh } });
  assert(!existsSync(join(node, 'bin/trantor')), 'plain npm install must not recreate the second copy');
  const copies = (await run('/bin/sh', ['-lc', 'which -a trantor'])).split('\n');
  assert.equal(copies[0], join(local, 'bin/trantor'));
  assert.deepEqual(copies.filter(path => path.startsWith(home)), [join(local, 'bin/trantor')]);
  assert.equal((await setup()).steps[0].changed, false);
  const profile = join(home, '.profile'), repairedProfile = readFileSync(profile, 'utf8');
  const verify = () => sh(PREFIX + verifyLoginScript(version));
  writeFileSync(profile, oldLine + '\n' + own);
  await assert.rejects(verify, error => {
    assert.match(error.diagnostic, /npm.*prefix/i);
    return true;
  }, 'an old profile must not borrow npm_config_prefix from setup');
  writeFileSync(profile, repairedProfile + 'export npm_config_prefix="$HOME/wrong-prefix"\n');
  await assert.rejects(verify, error => {
    assert.match(error.diagnostic, /wrong-prefix/);
    return true;
  }, 'the login npm prefix must be checked even when trantor is correct');
  writeFileSync(profile, repairedProfile);
  await verify();
  await install(local, old); await install(node, old);
  const upgraded = await setup(); assert.equal(upgraded.ok, true, JSON.stringify(upgraded));
  assert.equal(await run('/bin/sh', ['-lc', 'trantor --version']), version);
  assert(!existsSync(join(node, 'bin/trantor')));
  // Generate the launcher with a fake systemctl; never start a host service.
  writeFileSync(join(node, 'bin/systemctl'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(managed, 'supervisor.sh'), '#!/bin/sh\n' + oldLine + '\n', { mode: 0o700 });
  await sh(supervisorScript([]));
  writeFileSync(join(managed, 'supervisor.mjs'), 'console.log(process.env.npm_config_prefix);\n');
  assert.equal(await run('/bin/sh', [join(managed, 'supervisor.sh')]), local);
  const foreign = join(home, 'personal-bin'); mkdirSync(foreign);
  writeFileSync(join(foreign, 'trantor'), '#!/bin/sh\necho 0.0.2\n', { mode: 0o755 });
  writeFileSync(join(home, '.profile'), readFileSync(join(home, '.profile'), 'utf8') + `export PATH="${foreign}:$PATH"\n`);
  const failed = await setup();
  assert.equal(failed.ok, false, 'a personal PATH override must fail the step');
  assert.match(failed.steps[0].reason, /personal-bin\/trantor/);
  assert.match(failed.steps[0].reason, /0\.0\.2/);
  assert(existsSync(join(foreign, 'trantor')), 'never remove a personal installation');
  rmSync(join(managed, 'trantor.sha256'));
  await install(local, old);
  const failedInstall = await setup();
  assert.equal(failedInstall.ok, false, 'fresh installs also verify the login shell');
  assert.match(failedInstall.steps[0].reason, /personal-bin\/trantor/);
  assert(!existsSync(join(managed, 'trantor.sha256')), 'a failed verification cannot save the installed digest');
  return 1;
}
