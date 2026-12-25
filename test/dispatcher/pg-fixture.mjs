import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
  accessSync,
  chownSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from '../lib/test-hub.mjs';
import { cleanUpWhenGone } from '../lib/outlive-guard.mjs';

const REQUIRED_BINARIES = ['postgres', 'initdb', 'pg_ctl'];
const LINUX_PG_ROOT = '/usr/lib/postgresql';
const HOMEBREW_OPT_ROOT = '/opt/homebrew/opt';
const UNPRIVILEGED_USERS = ['postgres', '_postgres', 'nobody'];

const configured = process.env.DISPATCHER_TEST_DATABASE_URL || process.env.RELAY_TEST_PG_URL;
let connection;
let cluster;
let socket;
let pgUser;

function isFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath) {
  try {
    const st = statSync(filePath);
    if (!st.isFile() || (st.mode & 0o111) === 0) return false;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseVersionParts(text) {
  const match = String(text).match(/^(\d+(?:\.\d+)*)$/);
  if (!match) return null;
  return match[1].split('.').map(part => Number.parseInt(part, 10));
}

function parseHomebrewVersion(name, fullPath) {
  const fromName = name.match(/^postgresql@(\d+(?:\.\d+)*)$/);
  if (fromName) return parseVersionParts(fromName[1]);
  try {
    const resolved = realpathSync(fullPath);
    const fromRealpath = resolved.match(/\/postgresql@(\d+(?:\.\d+)*)(?:\/|$)/);
    if (fromRealpath) return parseVersionParts(fromRealpath[1]);
  } catch {}
  return null;
}

function compareVersionDesc(a, b) {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (b[i] ?? 0) - (a[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function listLinuxPgBinDirs(root = LINUX_PG_ROOT) {
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  return entries
    .map(name => ({ name, version: parseVersionParts(name), bin: join(root, name, 'bin') }))
    .sort((a, b) => compareVersionDesc(a.version, b.version) || b.name.localeCompare(a.name))
    .map(entry => entry.bin);
}

function listHomebrewPgBinDirs(root = HOMEBREW_OPT_ROOT) {
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return [];
  }
  return entries
    .filter(name => /^postgresql($|@)/.test(name))
    .map(name => ({
      name,
      version: parseHomebrewVersion(name, join(root, name)),
      bin: join(root, name, 'bin'),
    }))
    .sort((a, b) => compareVersionDesc(a.version, b.version) || b.name.localeCompare(a.name))
    .map(entry => entry.bin);
}

function findInPathDirs(pathDirs) {
  const found = {};
  for (const binary of REQUIRED_BINARIES) {
    for (const dir of pathDirs) {
      if (!dir) continue;
      const candidate = join(dir, binary);
      if (isExecutableFile(candidate)) {
        found[binary] = candidate;
        break;
      }
    }
  }
  return found;
}

function findInDir(dir) {
  const found = {};
  const nonExecutable = [];
  for (const binary of REQUIRED_BINARIES) {
    const candidate = join(dir, binary);
    if (isExecutableFile(candidate)) found[binary] = candidate;
    else if (isFile(candidate)) nonExecutable.push(binary);
  }
  return { found, nonExecutable };
}

function defaultProbeBinary(binary) {
  return spawnSync(binary, ['--version'], { encoding: 'utf8' });
}

export function discoverPostgresBinaries({
  pathEnv = process.env.PATH || '',
  linuxRoot = LINUX_PG_ROOT,
  homebrewRoot = HOMEBREW_OPT_ROOT,
  probeBinary = defaultProbeBinary,
} = {}) {
  const pathDirs = pathEnv.split(delimiter).filter(Boolean);
  let partial = null;
  let brokenPerms = null;

  const validateComplete = (bins, source, binDir) => {
    for (const binary of REQUIRED_BINARIES) {
      const probe = probeBinary(bins[binary]);
      if (probe.error || probe.status !== 0) {
        const detail = probe.error?.message || (probe.stderr || probe.stdout || '').trim() || `exit ${probe.status}`;
        return {
          status: 'error',
          error: new Error(`PostgreSQL binary ${bins[binary]} failed --version: ${detail}`),
        };
      }
    }
    return { status: 'ok', bins, binDir, source };
  };

  const pathFound = findInPathDirs(pathDirs);
  if (Object.keys(pathFound).length === REQUIRED_BINARIES.length) {
    return validateComplete(pathFound, 'PATH', dirname(pathFound.postgres));
  }
  if (Object.keys(pathFound).length > 0) {
    partial = { source: 'PATH', found: pathFound };
  }

  const candidateDirs = [
    ...listLinuxPgBinDirs(linuxRoot),
    ...listHomebrewPgBinDirs(homebrewRoot),
  ];
  for (const dir of candidateDirs) {
    const { found, nonExecutable } = findInDir(dir);
    if (Object.keys(found).length === REQUIRED_BINARIES.length) {
      return validateComplete(found, dir, dir);
    }
    if (Object.keys(found).length > 0 && !partial) {
      partial = { source: dir, found };
    }
    if (nonExecutable.length > 0 && !brokenPerms) {
      brokenPerms = { source: dir, nonExecutable };
    }
  }

  if (partial) {
    const foundNames = Object.keys(partial.found).join(', ');
    const missingNames = REQUIRED_BINARIES.filter(b => !partial.found[b]).join(', ');
    return {
      status: 'error',
      error: new Error(
        `Incomplete PostgreSQL server binaries in ${partial.source}: found ${foundNames}, missing ${missingNames}`,
      ),
    };
  }
  if (brokenPerms) {
    return {
      status: 'error',
      error: new Error(
        `PostgreSQL server binaries in ${brokenPerms.source} are not executable: ${brokenPerms.nonExecutable.join(', ')}`,
      ),
    };
  }

  return {
    status: 'missing',
    reason: 'Live PostgreSQL test skipped: no PostgreSQL server binaries (postgres, initdb, pg_ctl) found in PATH, /usr/lib/postgresql/*/bin, or /opt/homebrew/opt/postgresql*/bin; install PostgreSQL or set DISPATCHER_TEST_DATABASE_URL',
  };
}

function isRoot() {
  return process.geteuid?.() === 0;
}

function findSystemBinary(name, fallbackDirs = []) {
  const pathDirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of [...pathDirs, ...fallbackDirs]) {
    const candidate = join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function findUnprivilegedUser(candidates = UNPRIVILEGED_USERS) {
  const idBin = findSystemBinary('id', ['/usr/bin', '/bin']) || 'id';
  for (const name of candidates) {
    const uidRes = spawnSync(idBin, ['-u', name], { encoding: 'utf8' });
    if (uidRes.status !== 0) continue;
    const gidRes = spawnSync(idBin, ['-g', name], { encoding: 'utf8' });
    if (gidRes.status !== 0) continue;
    const uid = Number.parseInt(uidRes.stdout.trim(), 10);
    const gid = Number.parseInt(gidRes.stdout.trim(), 10);
    if (Number.isInteger(uid) && uid > 0 && Number.isInteger(gid) && gid >= 0) {
      return { name, uid, gid };
    }
  }
  return null;
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, "'\\''")}'`;
}

export function buildRootCommand(userName, binary, args, {
  runuserBin = findSystemBinary('runuser', ['/usr/sbin', '/sbin', '/usr/bin', '/bin']),
  suBin = findSystemBinary('su', ['/usr/bin', '/bin', '/usr/sbin', '/sbin']),
  platform = process.platform,
} = {}) {
  if (runuserBin) {
    return { command: runuserBin, args: ['-u', userName, '--', binary, ...args] };
  }
  if (suBin) {
    const cmdLine = [binary, ...args].map(shellQuote).join(' ');
    const suArgs = platform === 'linux'
      ? ['-s', '/bin/sh', userName, '-c', cmdLine]
      : [userName, '-c', cmdLine];
    return { command: suBin, args: suArgs };
  }
  throw new Error(`Cannot start PostgreSQL as root: neither runuser nor su was found to switch to user ${userName}`);
}

function cleanPgEnv(binDir, { tempDir, homeDir } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('PG') || key === 'BASH_ENV') continue;
    env[key] = value;
  }
  const basePath = env.PATH || '/usr/local/bin:/usr/bin:/bin';
  env.PATH = binDir ? `${binDir}${delimiter}${basePath}` : basePath;
  if (tempDir) env.TMPDIR = tempDir;
  if (homeDir) env.HOME = homeDir;
  return env;
}

function runPgCommand(binary, args, { user, cwd, env, logFile }) {
  const invocation = user
    ? buildRootCommand(user.name, binary, args)
    : { command: binary, args };
  const result = spawnSync(invocation.command, invocation.args, { cwd, env, encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    const parts = [
      `PostgreSQL command failed (${basename(binary)}): exit ${result.status ?? 'null'}`,
    ];
    if (result.error) parts.push(`error: ${result.error.message}`);
    const stderr = (result.stderr || '').trim();
    const stdout = (result.stdout || '').trim();
    if (stderr) parts.push(`stderr: ${stderr}`);
    else if (stdout) parts.push(`stdout: ${stdout}`);
    if (logFile && existsSync(logFile)) {
      try {
        const log = readFileSync(logFile, 'utf8').trim();
        if (log) parts.push(`pg.log:\n${log.slice(-2000)}`);
      } catch {}
    }
    throw new Error(parts.join('\n'));
  }
  return result;
}

const discovery = configured ? { status: 'configured' } : discoverPostgresBinaries();
const skip = discovery.status === 'missing' ? discovery.reason : false;

export function pgTest(name, fn) {
  if (skip) return test(name, { skip }, fn);
  if (discovery.status === 'error') {
    return test(name, () => {
      throw discovery.error;
    });
  }
  return test(name, fn);
}

function cleanupCluster() {
  const dir = cluster;
  const sock = socket;
  const user = pgUser;
  cluster = null;
  socket = null;
  pgUser = null;
  if (dir) {
    try {
      const data = join(dir, 'pg-data');
      if (discovery.status === 'ok' && existsSync(join(data, 'postmaster.pid'))) {
        const env = cleanPgEnv(discovery.binDir, user ? { tempDir: '/tmp', homeDir: dir } : {});
        const stopArgs = ['-D', data, '-w', '-m', 'fast', 'stop'];
        const fastInvocation = user
          ? buildRootCommand(user.name, discovery.bins.pg_ctl, stopArgs)
          : { command: discovery.bins.pg_ctl, args: stopArgs };
        const stopped = spawnSync(fastInvocation.command, fastInvocation.args, { cwd: dir, env, encoding: 'utf8' });
        if (stopped.error || stopped.status !== 0) {
          const immArgs = ['-D', data, '-w', '-m', 'immediate', 'stop'];
          const immInvocation = user
            ? buildRootCommand(user.name, discovery.bins.pg_ctl, immArgs)
            : { command: discovery.bins.pg_ctl, args: immArgs };
          spawnSync(immInvocation.command, immInvocation.args, { cwd: dir, env, encoding: 'utf8' });
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (sock) rmSync(sock, { recursive: true, force: true });
}

after(() => {
  cleanupCluster();
});
process.once('exit', cleanupCluster);

async function startPostgres() {
  if (configured) return { connectionString: configured };
  if (discovery.status === 'error') throw discovery.error;
  assert.equal(skip, false, 'PostgreSQL fixtures must run inside pgTest');
  const root = isRoot();
  const user = root ? findUnprivilegedUser() : null;
  if (root && !user) {
    throw new Error(`Cannot start PostgreSQL as root: no unprivileged user (${UNPRIVILEGED_USERS.join(', ')}) found`);
  }
  let baseDir;
  if (root) {
    baseDir = '/tmp';
  } else {
    baseDir = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
    mkdirSync(baseDir, { recursive: true });
  }
  cluster = mkdtempSync(join(baseDir, root ? 'trantor-pg-data-' : 'dispatcher-pg-'));
  // macOS limits Unix socket paths to 103 bytes; the runner's TMPDIR exceeds that.
  socket = mkdtempSync('/tmp/trantor-pg-');
  pgUser = user;
  if (user) {
    chownSync(cluster, user.uid, user.gid);
    chownSync(socket, user.uid, user.gid);
  }
  const data = join(cluster, 'pg-data');
  const logFile = join(cluster, 'pg.log');
  const env = cleanPgEnv(discovery.binDir, user ? { tempDir: '/tmp', homeDir: cluster } : {});
  const stopArgs = ['-D', data, '-m', 'immediate', 'stop'];
  const stopper = user ? buildRootCommand(user.name, discovery.bins.pg_ctl, stopArgs) : { command: discovery.bins.pg_ctl, args: stopArgs };
  cleanUpWhenGone({ folder: cluster, other: socket, stop: [stopper.command, ...stopper.args], env });
  try {
    runPgCommand(discovery.bins.initdb, ['-D', data, '-U', 'trantor', '-A', 'trust', '--no-locale', '-E', 'UTF8'], {
      user,
      cwd: cluster,
      env,
    });
    const port = await freePort();
    runPgCommand(discovery.bins.pg_ctl, [
      '-D', data,
      '-o', `-c listen_addresses='' -p ${port} -k '${socket}'`,
      '-l', logFile,
      '-w', 'start',
    ], {
      user,
      cwd: cluster,
      env,
      logFile,
    });
    return { host: socket, port, user: 'trantor', database: 'postgres' };
  } catch (error) {
    cleanupCluster();
    throw error;
  }
}

export function postgresConnection() {
  connection ??= startPostgres();
  return connection;
}
