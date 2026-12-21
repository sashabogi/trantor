import { execFile } from 'node:child_process';

const DEPLOY = /deploy|vercel|netlify|cloudflare|render\.com|railway|amplify|firebase|pages/i;
const FAILED = new Set(['failure', 'error', 'blocked', 'action_required', 'cancelled', 'timed_out', 'startup_failure']);
const PASSED = new Set(['success', 'neutral', 'skipped', 'inactive']);
const clean = value => String(value || '').replace(/[\r\n\x00-\x1f]/g, ' ').slice(0, 160);

export function verifiedSha(note) {
  return String(note || '').match(/\bverified at\s+([0-9a-f]{7,40})\b/i)?.[1] || null;
}

function githubRepo(remote) {
  const match = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(remote);
  return match ? `${match[1]}/${match[2]}` : null;
}

// #17566: the total lookup is bounded, including pagination and deployment status reads.
export async function deploymentVerdict(cwd, sha, { timeoutMs = 10000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  const run = async (command, args) => {
    if (Date.now() >= deadline) return null;
    return new Promise(resolve => {
      const child = execFile(command, args, { cwd, encoding: 'utf8', timeout: Math.max(1, deadline - Date.now()),
        maxBuffer: 4 * 1024 * 1024 }, (error, stdout) => resolve(error ? null : stdout.trim()));
      child.stdin?.end();
    });
  };
  const skipped = reason => ({ state: 'skipped', sha, line: `deploy: skipped (${reason})` });
  if (!/^[0-9a-f]{7,40}$/i.test(sha || '')) return skipped('no verified commit');
  sha = await run('git', ['rev-parse', '--verify', `${sha}^{commit}`]) || sha;
  const repo = githubRepo(await run('git', ['remote', 'get-url', 'origin']) || '');
  if (!repo) return skipped('no GitHub origin');
  if (await run('gh', ['auth', 'status', '--hostname', 'github.com']) === null) return skipped('gh unavailable or not logged in');
  const rows = [], unavailable = [];
  const api = async (path, label, field) => {
    const output = await run('gh', ['api', path, '--hostname', 'github.com', '--paginate', '--slurp']);
    try {
      const pages = JSON.parse(output);
      if (!Array.isArray(pages) || !pages.every(page => Array.isArray(field ? page?.[field] : page))) throw new Error('invalid pages');
      return pages;
    } catch { unavailable.push(label); return []; }
  };
  const add = (name, state) => rows.push({ name: clean(name), state: clean(state || 'pending').toLowerCase() });
  const isDeploy = row => DEPLOY.test([row.context, row.name, row.target_url, row.details_url, row.app?.slug].filter(Boolean).join(' '));
  const prefix = `repos/${repo}`;
  for (const page of await api(`${prefix}/commits/${sha}/status`, 'commit statuses', 'statuses')) {
    for (const row of page.statuses) if (row && isDeploy(row)) add(row.context, row.state);
  }
  for (const page of await api(`${prefix}/commits/${sha}/check-runs`, 'check runs', 'check_runs')) {
    for (const row of page.check_runs) if (row && isDeploy(row)) add(row.name, row.conclusion || row.status);
  }
  for (const deployments of await api(`${prefix}/deployments?sha=${sha}&per_page=100`, 'deployments')) {
    for (const deployment of deployments) {
      if (!Number.isSafeInteger(deployment?.id)) { unavailable.push('deployment id'); continue; }
      const pages = await api(`${prefix}/deployments/${deployment.id}/statuses?per_page=100`, `deployment ${deployment.id}`);
      const latest = pages.flat()[0];
      add(`deployment ${deployment.environment || deployment.id}`, latest?.state);
    }
  }
  const failed = rows.filter(row => FAILED.has(row.state));
  const pending = rows.filter(row => !FAILED.has(row.state) && !PASSED.has(row.state));
  const details = entries => entries.map(row => `${row.name} (${row.state})`).join('; ').slice(0, 600);
  const missing = unavailable.join(', ').slice(0, 300);
  const suffix = unavailable.length ? `; lookup incomplete: ${missing}` : '';
  if (failed.length) return { state: 'failed', sha, line: `deploy-failed: ${details(failed)}${suffix}` };
  if (pending.length) return { state: 'pending', sha, line: `deploy-pending: ${details(pending)}${suffix}` };
  if (unavailable.length) return skipped(`GitHub lookup unavailable: ${missing}`);
  return { state: rows.length ? 'success' : 'none', sha,
    line: rows.length ? `deploy: success (${sha})` : `deploy: none reported for ${sha}` };
}

export function appendDeployment(note, verdict) {
  if (!verdict) return note;
  const text = String(note || '');
  const blast = /\nblast: [^\n]*$/.exec(text);
  const tail = `${blast?.[0] || ''}\n${verdict.line}`;
  const body = blast ? text.slice(0, blast.index) : text;
  return `${body.slice(0, Math.max(0, 2000 - tail.length))}${tail}`;
}
