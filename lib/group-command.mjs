import { spawn } from 'node:child_process';

const GRACE_MS = 1000;
const POLL_MS = 25;
const pause = ms => new Promise(resolve => { setTimeout(resolve, ms); });

function signalGroup(pid, signal) {
  try { process.kill(-pid, signal); return true; } catch { return false; }
}

async function endGroup(pid) {
  if (!signalGroup(pid, 'SIGTERM')) return;
  const deadline = Date.now() + GRACE_MS;
  while (Date.now() < deadline) {
    if (!signalGroup(pid, 0)) return;
    await pause(POLL_MS);
  }
  signalGroup(pid, 'SIGKILL');
}

// Runs a command as the leader of its own process group and ends the whole group before resolving.
// Some CLIs start helpers (agy starts every configured MCP server for a plain `usage`) and exit
// without stopping them. The helpers then belong to nobody and pile up with each call.
export function groupCommand(binary, args, { env, cwd, timeout = 8000, maxBuffer = 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    const child = spawn(binary, args, { env, cwd, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const text = { stdout: '', stderr: '' };
    let error = null;
    let settled = false;
    const fail = code => {
      if (error) return;
      error = Object.assign(new Error(`${binary} ${code}`), { code });
      signalGroup(child.pid, 'SIGKILL');
    };
    const timer = setTimeout(() => fail('ETIMEDOUT'), timeout);
    const settle = (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolve({ status, signal, ...text, error });
    };
    for (const name of ['stdout', 'stderr']) {
      child[name].setEncoding('utf8').on('data', chunk => {
        text[name] += chunk;
        if (text[name].length > maxBuffer) fail('ENOBUFS');
      });
    }
    child.on('error', spawnError => { error ??= spawnError; if (!child.pid) settle(null, null); });
    // Not 'close' alone: a helper that kept the pipe open would hold it back forever.
    child.on('close', (status, signal) => { if (!child.pid) settle(status, signal); });
    child.on('exit', async (status, signal) => {
      const closed = new Promise(done => { child.once('close', done); });
      await endGroup(child.pid);
      await Promise.race([closed, pause(GRACE_MS)]);
      settle(status, signal);
    });
  });
}
