#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openHistory } from '../lib/history/index.mjs';
const USAGE = 'trantor history list|show|search|forget --project <name> [--chat <id>] [--query <words>] [--around <turn>] [--limit n] [--before cursor] [--exclude-seats] --json';
function parse(args) {
  const command = args.shift(), options = {};
  if (!['list', 'show', 'search', 'forget', 'index-worker'].includes(command)) throw new Error(USAGE);
  const allowed = { list: ['limit', 'before'], show: ['chat', 'around', 'limit'], search: ['query', 'limit'], forget: ['chat'], 'index-worker': [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') continue;
    if (args[i] === '--exclude-seats' && ['list', 'search'].includes(command)) {
      options.excludeSeats = true;
      continue;
    }
    // Keep literal flags such as --help inside one argument through the CLI dispatcher.
    if (command === 'search' && args[i].startsWith('--query=')) {
      options.query = args[i].slice('--query='.length);
      continue;
    }
    const key = args[i].slice(2);
    if (!args[i].startsWith('--') || !['project', ...allowed[command]].includes(key) || args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new Error(USAGE);
    options[key] = args[++i];
  }
  if (!options.project || (command === 'show' && !options.chat) || (command === 'search' && !options.query)) throw new Error(USAGE);
  return { command, options };
}
function startWorker(project) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'index-worker', '--project', project], { detached: true, stdio: 'ignore', env: process.env });
  child.on('error', () => {});
  child.unref();
}
let history;
try {
  const { command, options } = parse(process.argv.slice(2));
  history = openHistory(options.project);
  if (command === 'index-worker') {
    const deadline = setTimeout(() => process.exit(1), 10 * 60 * 1000);
    try { await history.update(); } finally { clearTimeout(deadline); }
  } else if (command === 'forget') console.log(JSON.stringify(await history.forget(options.chat)));
  else {
    const cold = history.enabled && history.store.entries('source').length === 0;
    const progress = await history.update({ catalogOnly: cold });
    if (progress.indexing) startWorker(options.project);
    console.log(JSON.stringify(history[command](options)));
  }
} catch {
  console.error('History command failed. Check its arguments, local store access, and SQLite availability. ' + USAGE);
  process.exitCode = 1;
} finally { history?.close(); }
