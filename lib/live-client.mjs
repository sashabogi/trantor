import { rememberLiveStatus } from './live-brief.mjs';
import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { dep } from './dep.mjs';
const { z } = await dep('zod');

export const liveArguments = {
  action: z.enum(['start', 'step', 'progress', 'log', 'add', 'note', 'cost', 'done', 'stop', 'show', 'mark', 'put-away', 'bring-back', 'answered', 'build', 'move-file']),
  value: z.string().optional().describe('For start, the item title (takes precedence over title); for add, the local file path; for mark, waits|old|approved; for build, the build name (e.g. "14"); for move-file, the entry id to move.'), id: z.string().optional(), kind: z.enum(['model', 'job', 'media', 'page']).optional(),
  steps: z.number().int().optional(), place: z.string().optional(), url: z.string().optional(), n: z.number().int().optional(),
  left: z.string().optional(), title: z.string().optional().describe('For start, the item title when value is blank; for add, the file title, defaulting to its readable filename.'), poster: z.string().optional(), saved: z.string().optional(),
  lines: z.array(z.string()).optional(), offers: z.array(z.string()).optional(),
  quietAfter: z.number().int().optional().describe('Minutes without news before the item shows as quiet: 20 unless you name more, for example 180 for a training that reports every few hours.'),
  file: z.string().optional(), name: z.string().optional(), data: z.string().optional(),
  group: z.string().optional().describe('start: the library group, for example "Films".'),
  versionOf: z.string().optional().describe('add: the entry id whose version this file joins; pairs a tall with a wide of one version.'),
  made: z.string().optional().describe('add: when this was made, as a local wall clock or a zoned ISO string; default now.'),
  changed: z.string().optional().describe('add: what is different in this version, at most 200 chars.'),
  format: z.enum(['tall', 'wide']).optional().describe('add: which half of a tall/wide pair this file is.'),
  part: z.boolean().optional().describe('add: this file is a part (a shot, a key picture), not a version.'),
  has: z.array(z.string()).optional().describe('build: item ids this build has; each is recorded at its current version.'),
  to: z.string().optional().describe('move-file: the item id that receives the entry.'),
  app: z.string().optional().describe('build: which app this build is for, optional.'),
  reason: z.string().optional().describe('mark: why an approved item waits again.'),
  card: z.number().int().optional().describe('start: the card id this Live item belongs to.'),
  replaces: z.string().optional().describe('start: the earlier Live item id this round replaces.'),
};
const readableName = name => {
  const words = name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || name.trim() || 'Media';
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 80);
};
// A made string without a zone is the sender's wall clock: Date's own parser reads it in the
// sender's zone. Returns null when the string names its zone; the hub reads those as written.
const madeToMs = made => {
  const match = String(made).trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  return new Date(+match[1], +match[2] - 1, +match[3], +match[4], +match[5], +(match[6] || 0)).getTime();
};
// A film's piece has to get through a slow line too; everything else must answer quickly.
const MAX_FILE = 64 * 1024 * 1024, HEAVY_FILM = 20 * 1024 * 1024, PIECE = 512 * 1024, ANSWER_MS = 5000, PIECE_MS = 30000;
const FILM_BRANDS = new Set(['qt  ', 'isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V ']);
function isFilm(bytes, name, answer) {
  if (answer?.entry?.type) return answer.entry.type === 'film';
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('latin1') === 'ftyp' && FILM_BRANDS.has(bytes.subarray(8, 12).toString('latin1'))) return true;
  if (bytes.length >= 4 && bytes.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) && bytes.subarray(0, 4096).includes(Buffer.from('webm'))) return true;
  return /\.(mp4|m4v|mov|webm|mkv|avi)$/i.test(name);
}
function heavyFilmHint(size, name) {
  const mb = size / (1024 * 1024);
  const sizeText = `${mb < 21 ? mb.toFixed(1) : Math.round(mb)} MB`;
  const stem = name.replace(/\.[^.]+$/, '') || 'film';
  const q = s => /^[A-Za-z0-9._/-]+$/.test(s) ? s : JSON.stringify(s);
  const cmd = `ffmpeg -i ${q(name)} -vf "scale='min(1280,iw)':-2" -c:v libx264 -crf 24 -pix_fmt yuv420p -c:a aac -b:a 128k -movflags +faststart ${q(`${stem}-web.mp4`)}`;
  return `Added (${sizeText}). People watch Live films on a phone, so a lighter file with its index in front plays much sooner: ${cmd}`;
}
const fields = args => {
  switch (args.action) {
    case 'start': return { title: args.value?.trim() || args.title?.trim(), kind: args.kind || 'job', stepTotal: args.steps, place: args.place, url: args.url, group: args.group, card: args.card, replaces: args.replaces };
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
  if (args.versionOf) facts.versionOf = args.versionOf;
  // A made without a zone is the sender's own wall clock: to milliseconds here, in the sender's
  // zone. A string with a zone in it goes through and the hub reads it as written.
  if (args.made) facts.madeAt = madeToMs(args.made) ?? args.made;
  if (args.changed) facts.changed = args.changed;
  if (args.format) facts.format = args.format;
  if (args.part) facts.role = 'part';
  let answer;
  for (let offset = 0; offset < bytes.length; offset += PIECE) {
    const piece = { ...facts, offset, data: bytes.subarray(offset, offset + PIECE).toString('base64') };
    // The same upload and offset make a lost acknowledgement safe to repeat once.
    try { answer = await call('POST', '/live/file', piece); }
    catch (error) { if (!error.retryable) throw error; answer = await call('POST', '/live/file', piece); }
    if (answer.off) return answer;
  }
  if (bytes.length > HEAVY_FILM && isFilm(bytes, name, answer)) return { ...answer, hint: heavyFilmHint(bytes.length, name) };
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
    // Builds are project-level; move-file names its entry and its target item.
    if (args.action === 'build') return call('POST', '/live/build', { name: args.value || '', app: args.app || '', has: (args.has || []).map(itemId => ({ id: itemId })) });
    if (args.action === 'move-file') return call('POST', '/live/move-file', { from: args.value || '', to: args.to || '' });
    if (args.action === 'mark') {
      if (!args.id) throw new Error('Give the item id: trantor live mark waits --id ID.');
      const body = { id: args.id, mark: args.value || '' };
      if (args.reason) body.reason = args.reason;
      return call('POST', '/live/mark', body);
    }
    if (args.action === 'put-away') {
      if (!args.id) throw new Error('Give the item id: trantor live put-away --id ID.');
      const body = { id: args.id };
      if (args.reason) body.reason = args.reason;
      return call('POST', '/live/put-away', body);
    }
    if (args.action === 'bring-back') {
      if (!args.id) throw new Error('Give the item id: trantor live bring-back --id ID.');
      return call('POST', '/live/bring-back', { id: args.id });
    }
    if (args.action === 'answered') {
      if (!args.id || !args.value?.trim()) throw new Error('Give the item id and their words: trantor live answered "Looks good" --id ID.');
      return call('POST', '/live/answered', { id: args.id, text: args.value.trim() });
    }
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
