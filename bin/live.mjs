#!/usr/bin/env node
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import { createLiveClient, liveRequest } from '../lib/live-client.mjs';
import { sessionContext } from '../hooks/lib/api.mjs';
import { hostId } from '../lib/project.mjs';

export function parseLiveArgs(argv) {
  const [action, ...rest] = argv, args = { action };
  const flags = new Set(['id', 'kind', 'steps', 'place', 'url', 'n', 'left', 'title', 'poster', 'saved', 'line', 'offer', 'quiet-after', 'has',
    'group', 'version-of', 'made', 'changed', 'format', 'to', 'app', 'reason', 'card', 'replaces']);
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (word === '--quiet' || word === '--json') continue;
    if (word === '--part') { args.part = true; continue; }
    if (!word.startsWith('--') && args.value === undefined) { args.value = word; continue; }
    const key = word.slice(2);
    if (!flags.has(key) || rest[i + 1] === undefined) throw new Error(`Unknown or incomplete Live option: ${word}`);
    const value = rest[++i];
    const field = key.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (key === 'line' || key === 'offer' || key === 'has') (args[key === 'line' ? 'lines' : key === 'offer' ? 'offers' : 'has'] ||= []).push(value);
    else if (key === 'quiet-after') args.quietAfter = Number(value);
    else args[field] = ['n', 'steps', 'card'].includes(key) ? Number(value) : value;
  }
  return args;
}
async function stdinLog(client, args, input) {
  let pending = '', batch = [], result;
  const decoder = new StringDecoder('utf8');
  const flush = async () => { if (batch.length) { result = await client.run({ ...args, lines: batch }); batch = []; } };
  for await (const chunk of input) {
    pending += decoder.write(Buffer.from(chunk));
    let newline;
    while ((newline = pending.indexOf('\n')) >= 0) {
      batch.push(pending.slice(0, newline).replace(/\r$/, '').slice(0, 200)); pending = pending.slice(newline + 1);
      if (batch.length >= 100) await flush();
    }
    pending = pending.slice(0, 200);
    await flush();
    if (result?.off) return result;
  }
  pending += decoder.end();
  if (pending) batch.push(pending.slice(0, 200));
  await flush(); return result;
}
export async function runLive(argv, { client, output = console.log, error = console.error, input = process.stdin } = {}) {
  try {
    const args = parseLiveArgs(argv);
    if (!client) {
      const { project, session } = sessionContext();
      client = createLiveClient({ project, session, machine: hostId(),
        request: (method, path, body, options) => liveRequest(method, path, body, { ...options, project, session }) });
    }
    const result = args.action === 'log' && args.value === '-' ? await stdinLog(client, args, input) : await client.run(args);
    if (result?.off) return 0;
    if (args.action === 'start') output(result.item.id);
    else if (args.action === 'show' || argv.includes('--json')) output(JSON.stringify(result));
    else if (args.action === 'add' && result?.hint) output(result.hint);
    return 0;
  } catch (cause) { error(`Live: ${cause.message.replace(/[\r\n]+/g, ' ')}`); return argv.includes('--quiet') ? 0 : 1; }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await runLive(process.argv.slice(2));
