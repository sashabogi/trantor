import { rememberLiveStatus } from './live-brief.mjs';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { dep } from './dep.mjs';
const { z } = await dep('zod');

export const liveArguments = {
  action: z.enum(['start', 'step', 'progress', 'log', 'add', 'note', 'cost', 'done', 'stop', 'show']),
  value: z.string().optional().describe('For start, the item title (takes precedence over title); for add, the local file path.'), id: z.string().optional(), kind: z.enum(['model', 'job', 'media', 'page']).optional(),
  steps: z.number().int().optional(), place: z.string().optional(), url: z.string().optional(), n: z.number().int().optional(),
  left: z.string().optional(), title: z.string().optional().describe('For start, the item title when value is blank; for add, the file title, defaulting to its readable filename.'), poster: z.string().optional(), saved: z.string().optional(),
  lines: z.array(z.string()).optional(), offers: z.array(z.string()).optional(),
  quietAfter: z.number().int().optional().describe('Minutes without news before the item shows as quiet: 20 unless you name more, for example 180 for a training that reports every few hours.'),
  file: z.string().optional(), name: z.string().optional(), data: z.string().optional(),
};
const readableName = name => {
  const words = name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || name.trim() || 'Media';
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 80);
};
// A film's piece has to get through a slow line too; everything else must answer quickly.
const MAX_FILE = 64 * 1024 * 1024, PIECE = 512 * 1024, ANSWER_MS = 5000, PIECE_MS = 30000;
const fields = args => {
  switch (args.action) {
    case 'start': return { title: args.value?.trim() || args.title?.trim(), kind: args.kind || 'job', stepTotal: args.steps, place: args.place, url: args.url };
    case 'step': return { step: args.value, stepNumber: args.n };
    case 'progress': return { progress: Number(args.value), leftText: args.left };
    case 'note': return { note: args.value };
    case 'cost': return { costText: args.value };
    case 'done': return { state: 'done', savedIn: args.saved };
    case 'stop': return { state: 'stopped', problem: { title: args.value || 'Stopped', lines: args.lines || [] }, offers: args.offers || [] };
    default: throw new Error('Unknown Live action.');
  }
};
async function fileBytes(args) {
  if (args.data !== undefined) {
    if (args.data.length > Math.ceil(MAX_FILE / 3) * 4) throw new Error('A Live file can be at most 64 MiB.');
    return { bytes: Buffer.from(args.data, 'base64'), name: args.name || 'media' };
  }
  const path = args.file || args.value;
  if (!path) throw new Error('Choose a file to add.');
  const info = await stat(path);
  if (!info.isFile() || info.size > MAX_FILE) throw new Error('Choose a regular file of at most 64 MiB.');
  return { bytes: await readFile(path), name: basename(path) };
}
async function add(call, args, id) {
  const { bytes, name } = await fileBytes(args);
  if (!bytes.length || bytes.length > MAX_FILE) throw new Error('Choose a nonempty file of at most 64 MiB.');
  let poster;
  if (args.poster) {
    const preview = await add(call, { file: args.poster }, id);
    if (preview.off) return preview;
    poster = preview.entry.id;
  }
  const facts = { item: id, upload: randomUUID(), name, title: args.title?.trim() || readableName(name), size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), poster };
  let answer;
  for (let offset = 0; offset < bytes.length; offset += PIECE) {
    const piece = { ...facts, offset, data: bytes.subarray(offset, offset + PIECE).toString('base64') };
    // The same upload and offset make a lost acknowledgement safe to repeat once.
    try { answer = await call('POST', '/live/file', piece); }
    catch (error) { if (!error.retryable) throw error; answer = await call('POST', '/live/file', piece); }
    if (answer.off) return answer;
  }
  return answer;
}
export function createLiveClient({ request, project, session, machine = '' }) {
  async function call(method, path, body) {
    let timer;
    const timeoutMs = method === 'POST' && path === '/live/file' ? PIECE_MS : ANSWER_MS;
    try {
      return await Promise.race([
        request(method, path, body === undefined ? undefined : { ...body, project, by: session }, { timeoutMs }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(`Live did not answer within ${timeoutMs / 1000} seconds.`), { retryable: true })), timeoutMs); }),
      ]);
    } finally { clearTimeout(timer); }
  }
  const list = () => call('GET', `/live?project=${encodeURIComponent(project)}`);
  async function run(args) {
    if (args.action === 'start' && !args.value?.trim() && !args.title?.trim()) throw new Error('Give this item a title: trantor live start "Title", or relay_live with action "start" and value or title "Title".');
    if (args.action === 'show') return args.id ? call('GET', `/live/item?project=${encodeURIComponent(project)}&id=${encodeURIComponent(args.id)}`) : list();
    const settings = await call('GET', '/live/settings');
    if (settings.enabled === false || settings.off) return { off: true };
    if (args.action === 'start') return call('POST', '/live/item', { ...fields(args), quietAfter: args.quietAfter, machine, id: args.id || randomUUID() });
    const id = args.id || (await list()).items.find(item => item.by === session && item.state === 'running')?.id;
    if (!id) throw new Error('Start a Live item first, or pass its id.');
    if (args.action === 'add') return add(call, args, id);
    if (args.action === 'log') {
      const lines = (args.lines || (args.value || '').split(/\r?\n/)).map(line => line.slice(0, 200));
      let answer;
      for (let offset = 0; offset < lines.length; offset += 500) {
        answer = await call('POST', '/live/item', { id, log: lines.slice(offset, offset + 500) });
        if (answer.off) return answer;
      }
      return answer;
    }
    return call('POST', '/live/item', { id, ...fields(args), quietAfter: args.quietAfter });
  }
  return { run };
}

export async function liveRequest(method, path, body, options) {
  const signal = AbortSignal.timeout(options.timeoutMs);
  const { loadIdentity, loadInstance, ensureEnrolled } = await import('../hooks/lib/api.mjs');
  const { resolveHub } = await import('./project.mjs');
  const { sfetchJson } = await import('./signed-fetch.mjs');
  const durable = loadIdentity(options.session);
  await ensureEnrolled(options.session, durable, options.project);
  signal.throwIfAborted();
  const identity = options.instance ? loadInstance(options.session, options.instance) : durable;
  try {
    const response = await sfetchJson(`${resolveHub(options.project)}${path}`, { method, payload: body, identity, signal });
    const result = await response.json();
    if (!response.ok) throw Object.assign(new Error(response.status === 404 ? 'Live is not available on this hub.' : result.error || `Live request failed (${response.status}).`),
      { retryable: response.status >= 500 });
    if (path === '/live/settings' && result.enabled !== undefined) rememberLiveStatus(resolveHub(options.project), result);
    else if (method === 'POST' && result.off) rememberLiveStatus(resolveHub(options.project), { enabled: false });
    return result;
  } catch (error) {
    if (signal.aborted || error.name === 'TypeError') error.retryable = true;
    throw error;
  }
}
