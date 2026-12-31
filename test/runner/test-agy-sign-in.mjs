// #19122: a sign-in made over ssh is seen by an agy that a service starts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGY_SEAT_COMMANDS, agyEnv, agyProbe } from '../../lib/agy-cli.mjs';
import { detectedCliBalanceRows } from '../../lib/providers.mjs';
import { discoverModels } from '../../lib/discovery/index.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const usage = fileURLToPath(new URL('./fixtures/agy-1.6.5-usage.json', import.meta.url));
const TOKEN = '.gemini/antigravity-cli/antigravity-oauth-token-unified';

// Behaves like agy 1.6.6: the token file counts only in a remote session, else the keyring is asked.
const STAND_IN = `#!/bin/sh
echo "tty=\${SSH_TTY:-} $*" >> "$HOME/calls"
signed=
if [ -n "\${SSH_CONNECTION:-}\${SSH_CLIENT:-}\${SSH_TTY:-}" ]; then [ -f "$HOME/${TOKEN}" ] && signed=1
elif [ -f "$HOME/keyring" ]; then signed=1; fi
if [ -z "$signed" ]; then echo "Error: not signed in; run 'agy login' to sign in" >&2; exit 1; fi
case "$1" in
  login) echo "Signed in (Google OAuth).";;
  usage) cat "${usage}";;
  models) printf 'gemini-4-neon-high\\tGemini Neon (High)\\n';;
  *) echo '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}';;
esac
`;
function machine(t, { token = false, keyring = false } = {}) {
  mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
  const home = mkdtempSync(join(root, '.agent-bus-out', 'agy-sign-in-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin', 'agy'), STAND_IN, { mode: 0o755 });
  writeFileSync(join(home, 'prompt'), 'hello');
  if (keyring) writeFileSync(join(home, 'keyring'), '');
  if (token) {
    mkdirSync(dirname(join(home, TOKEN)), { recursive: true });
    writeFileSync(join(home, TOKEN), 'x');
    chmodSync(join(home, TOKEN), 0o000); // anyone who opens it fails
  }
  const env = { HOME: home, PATH: `${join(home, 'bin')}:${dirname(process.execPath)}:/usr/bin:/bin`,
    AGENT_BUS_DIR: join(home, 'bus'), RELAY_PROJECT: 'demo', RELAY_URL: 'http://127.0.0.1:3', TRANTOR_NO_KEYCHAIN: '1' };
  const turn = (name, extra = {}) => spawnSync('bash', ['-c', `set -o pipefail; { ${AGY_SEAT_COMMANDS[name].replaceAll('{P}', join(home, 'prompt'))
    .replaceAll('{M}', '').replaceAll('{SID}', 'one')} > >(cat) ; }`], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 10000 });
  return { home, env, turn, calls: () => readFileSync(join(home, 'calls'), 'utf8') };
}

test('the stand-in, like agy, misses its token file when a service starts it', t => {
  const { env } = machine(t, { token: true });
  const status = extra => spawnSync('agy', ['login', '--status'], { env: { ...env, ...extra }, timeout: 10000 }).status;
  assert.equal(status({}), 1);
  assert.equal(status({ SSH_TTY: '/dev/pts/1' }), 0);
});
test('every seat command signs in from the token file', t => {
  const { turn } = machine(t, { token: true });
  for (const name of ['first', 'next', 'firstById', 'nextById']) {
    const result = turn(name);
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    assert.match(result.stdout, /SUCCESS/);
  }
});
test('a keyring sign-in without a token file is left alone', async t => {
  const { env, turn, calls } = machine(t, { keyring: true });
  assert.equal(turn('first').status, 0);
  assert.equal((await agyProbe(env)).signedIn, true);
  assert.doesNotMatch(calls(), /tty=\S/);
  assert.equal(agyEnv(env), env);
});
test('a real remote session keeps its own values', t => {
  const { env, turn, calls } = machine(t, { token: true });
  for (const extra of [{ SSH_TTY: '/dev/pts/1' }, { SSH_CONNECTION: 'a 1 b 2' }]) {
    assert.deepEqual(agyEnv({ ...env, ...extra }), { ...env, ...extra });
    assert.equal(turn('first', extra).status, 0);
  }
  assert.doesNotMatch(calls(), /\/dev\/null/);
});
test('without any sign-in the seat still fails and the probe says so', async t => {
  const { env, turn } = machine(t);
  assert.equal(turn('first').status, 1);
  assert.equal((await agyProbe(env)).reason, 'not_logged_in');
});
test('balances and model discovery see the sign-in', async t => {
  const { home, env } = machine(t, { token: true });
  const row = (await detectedCliBalanceRows({ home, env, path: env.PATH })).find(r => r.provider === 'agy');
  assert.equal(row.ok, true);
  assert.deepEqual(row.windows.map(w => w.name), ['5h', '7d']);
  const models = await discoverModels({ providers: { agy: {} } }, { home, env, cachePath: false });
  assert.ok(JSON.stringify(models).includes('gemini-4-neon-high'));
});
test('doctor calls it authenticated, and signed out when it is not', t => {
  for (const token of [true, false]) {
    const { home, env } = machine(t, { token });
    const { stdout } = spawnSync(process.execPath, [join(root, 'bin/doctor.mjs')], { cwd: home, env, encoding: 'utf8', timeout: 50000 });
    assert.match(stdout, token ? /gemini \(Antigravity\): authenticated/ : /gemini \(Antigravity\): NOT authenticated/);
  }
});
test('sign in and sign out from Trantor use the same place', t => {
  const { home, env, calls } = machine(t, { token: true });
  const provider = (...args) => spawnSync(process.execPath, [join(root, 'bin/provider.mjs'), ...args], { cwd: home, env, encoding: 'utf8', timeout: 20000 });
  assert.equal(provider('login', 'agy').status, 0);
  assert.equal(provider('usage', 'agy').status, 0);
  assert.equal(provider('remove', 'agy', '--credentials').status, 0);
  for (const args of ['login', 'usage', '-p /logout']) assert.ok(calls().includes(`tty=/dev/null ${args}\n`), args);
});
