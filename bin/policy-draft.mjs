#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { signedPost, sessionContext } from '../hooks/lib/api.mjs';

export async function runPolicyDraft(args, { post = signedPost, context = sessionContext,
  print = console.log, report = console.error } = {}) {
  if (args.includes('--help')) {
    print('trantor dispatch policy draft [--project <project>] [--version <new-version>] [--json]\nPrints the full policy JSON; summary goes to stderr. --json prints {policy,summary}. Does not activate.');
    return 0;
  }
  const values = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--json') continue;
    if (!['--project', '--version'].includes(arg) || !args[index + 1] || args[index + 1].startsWith('--')) {
      report(`Invalid policy draft option: ${arg}`);
      return 2;
    }
    values[arg.slice(2)] = args[++index];
  }
  const project = values.project || context().project;
  if (!project) { report('Policy draft requires --project.'); return 2; }
  const request = { project };
  if (values.version) request.version = values.version;
  const response = await post('/dispatcher/policy/draft', request,
    { project, timeoutMs: 30_000 });
  if (!response.ok) {
    report(`Policy draft failed: ${response.json?.code || response.reason || `HTTP ${response.status}`}`);
    return 1;
  }
  const { policy, summary } = response.json;
  print(JSON.stringify(args.includes('--json') ? response.json : policy, null, 2));
  report(`Draft ${policy.version} (parent ${summary.parentVersion}): ${summary.rosterEntries} bound seats, ${summary.priorsDerived} priors from ${summary.rowsRead} history rows.`);
  report(JSON.stringify(summary, null, 2));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runPolicyDraft(process.argv.slice(2));
}
