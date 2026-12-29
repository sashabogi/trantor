import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, openSync, closeSync, readSync, writeSync, fsyncSync, readFileSync, renameSync, rmSync, ftruncateSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { wasSeen, markSeen, finished } from './live-seen.mjs';

export const LIVE_LIMITS = Object.freeze({ file: 64 * 1024 * 1024, piece: 2 * 1024 * 1024, project: 2 * 1024 ** 3, entries: 60 });
const text = max => z.string().max(max).refine(v => !v.includes('\0'));
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/).refine(v => v !== '.' && v !== '..');
const kinds = ['model', 'job', 'media', 'page'];
const types = ['image', 'model', 'film', 'sound'];
const page = text(2000).refine(value => {
  try { const u = new URL(value); return ['http:', 'https:'].includes(u.protocol) && ['localhost', '[::1]', '127.0.0.1'].includes(u.hostname) && !u.username && !u.password; }
  catch { return false; }
});
const patch = z.object({ title: text(200).optional(), machine: text(120).optional(), place: text(60).optional(),
  state: z.enum(['running', 'done', 'stopped']).optional(), step: text(120).optional(),
  stepNumber: z.number().int().nonnegative().optional(), stepTotal: z.number().int().nonnegative().optional(),
  progress: z.number().min(0).max(1).nullable().optional(), costText: text(60).optional(), leftText: text(60).optional(),
  note: text(500).optional(), problem: z.object({ title: text(200), lines: z.array(text(200)).max(5) }).nullable().optional(),
  offers: z.array(text(80)).max(2).optional(), savedIn: text(120).optional(), url: page.optional(),
  log: z.array(text(200)).max(500).optional(),
});
const fileInput = z.object({ upload: identifier, name: text(255).min(1).refine(v => !/[\\/\r\n]/.test(v) && v !== '.' && v !== '..'),
  title: text(80).default(''), size: z.number().int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  offset: z.number().int().nonnegative(), data: z.string(), poster: identifier.nullable().optional() });
const readableName = name => {
  const words = name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || name.trim() || 'Media';
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 80);
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const parse = (schema, value) => { const p = schema.safeParse(value); if (!p.success) fail(400, 'Some Live fields are invalid or too long.'); return p.data; };

export function liveFormat(bytes) {
  const ascii = (at, n) => bytes.subarray(at, at + n).toString('latin1');
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return ['image', 'image/png'];
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return ['image', 'image/jpeg'];
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return ['image', 'image/webp'];
  if (ascii(0, 4) === 'glTF' && bytes.length >= 12 && bytes.readUInt32LE(4) === 2 && bytes.readUInt32LE(8) === bytes.length) return ['model', 'model/gltf-binary'];
  if (ascii(0, 4) === 'PK\x03\x04' && bytes.length >= 30) {
    const name = ascii(30, bytes.readUInt16LE(26));
    if (/\.(usd|usdc|usda)$/i.test(name) && bytes.readUInt16LE(8) === 0) return ['model', 'model/vnd.usdz+zip'];
  }
  if (ascii(4, 4) === 'ftyp') {
    const brand = ascii(8, 4);
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return ['image', 'image/heic'];
    if (['M4A ', 'M4B '].includes(brand)) return ['sound', 'audio/mp4'];
    if (brand === 'qt  ') return ['film', 'video/quicktime'];
    if (['isom', 'iso2', 'mp41', 'mp42', 'avc1', 'M4V '].includes(brand)) return ['film', 'video/mp4'];
  }
  if (bytes.subarray(0, 4).equals(Buffer.from('1a45dfa3', 'hex')) && bytes.subarray(0, 4096).includes(Buffer.from('webm'))) return ['film', 'video/webm'];
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WAVE') return ['sound', 'audio/wav'];
  if (ascii(0, 3) === 'ID3' || (bytes[0] === 255 && (bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 6) !== 0)) return ['sound', 'audio/mpeg'];
  return null;
}

function changed(core, row) {
  const { markDirty, emit, now } = core;
  row.rev++; row.updatedAt = now(); markDirty();
  emit({ type: 'live.updated', project: row.project, id: row.id, rev: row.rev, state: row.state });
}

function remove(core, project, id) {
  const { state, folder, find, changed } = core;
  const row = find(project, id);
  if (!row) return;
  state.liveItems = state.liveItems.filter(item => item !== row);
  state.liveUploads = state.liveUploads.filter(up => up.project !== project || up.item !== id);
  rmSync(folder(row), { recursive: true, force: true }); changed(row);
}

function forget(core, project) {
  const { state, remove } = core;
  for (const item of state.liveItems.filter(item => item.project === project)) remove(project, item.id);
}

function sweep(core) {
  const { state, markDirty, now, settings, partial, disk, find, changed, remove } = core;
  for (const up of state.liveUploads) {
    if (now() - up.updatedAt < 10 * 60e3) continue;
    rmSync(partial(up), { force: true });
    if (!find(up.project, up.item)?.entries.some(entry => entry.sha256 === up.sha256)) rmSync(disk(up, up.sha256), { force: true });
    state.liveUploads = state.liveUploads.filter(row => row !== up); markDirty();
  }
  const days = [0, 7, 30].includes(settings().keepDays) ? settings().keepDays : 30;
  for (const row of state.liveItems) {
    const peer = state.peers[row.by];
    if (row.state === 'running' && now() - Math.max(row.updatedAt, peer?.lastSeen || 0) >= 30 * 60e3) {
      row.state = 'stopped'; row.endedAt = now(); row.step = 'The agent stopped without saying how it ended.'; changed(row);
    }
    if (days && row.endedAt !== null && now() - row.endedAt >= days * 86400e3) remove(row.project, row.id);
  }
}

function item(core, project, id) {
  const { find } = core;
  parse(identifier, project); parse(identifier, id);
  const row = find(project, id); if (!row) fail(404, 'This Live item is no longer here.'); return row;
}

function update(core, project, input, actor) {
  const { state, now, view, changed, find } = core;
  parse(identifier, project);
  if (input.id) parse(identifier, input.id);
  let row = input.id ? find(project, input.id) : null;
  const fields = parse(patch, input);
  if (kinds.includes(input.kind)) fields.kind = input.kind;
  if ((fields.url || row?.url) && (fields.kind || row?.kind || 'job') !== 'page') fail(400, 'Only a page can have a Live URL.');
  if (!row) {
    if (!fields.title?.trim()) fail(400, 'Give the new Live item a nonblank title in the title field.');
    fields.title = fields.title.trim();
    row = { id: input.id || randomUUID(), project, title: '', by: actor.name, machine: '', place: '', kind: 'job', state: 'running',
      step: '', stepNumber: 0, stepTotal: 0, progress: null, startedAt: now(), updatedAt: now(), endedAt: null,
      costText: '', leftText: '', note: '', problem: null, offers: [], savedIn: '', log: [], entries: [], rev: 0, _key: actor.key };
    state.liveItems.push(row);
  }
  const log = fields.log; delete fields.log;
  Object.assign(row, fields);
  if (log) row.log = [...row.log, ...log].slice(-500);
  if (row.state !== 'running') row.endedAt ??= now(); else row.endedAt = null;
  changed(row); return { item: view(row) };
}

function usage(core, project) {
  const { state } = core;
  let total = 0;
  for (const row of state.liveItems.filter(row => row.project === project)) {
    const unique = new Map(row.entries.map(entry => [entry.sha256, entry.size]));
    total += [...unique.values()].reduce((a, b) => a + b, 0);
  }
  return total + state.liveUploads.filter(up => up.project === project).reduce((a, up) => a + up.size, 0);
}

function uploadInput(core, row, input) {
  const { limits } = core;
  const b = parse(fileInput, input);
  if (b.size > limits.file) fail(413, 'A Live file can be at most 64 MiB.');
  if (b.data.length > Math.ceil(limits.piece / 3) * 4 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(b.data)) fail(413, 'Send at most 2 MiB in each Live piece.');
  const bytes = Buffer.from(b.data, 'base64');
  if (bytes.length > limits.piece) fail(413, 'Send at most 2 MiB in each Live piece.');
  if (!bytes.length || b.offset + bytes.length > b.size) fail(400, 'This Live piece has an invalid size or offset.');
  if (b.poster && !row.entries.some(e => e.id === b.poster && e.type === 'image')) fail(400, 'The poster must be a picture in this item.');
  return { b, bytes };
}

function matchPiece(core, path, offset, bytes) {
  const fd = openSync(path, 'r'); const previous = Buffer.alloc(bytes.length);
  try { return readSync(fd, previous, 0, bytes.length, offset) === bytes.length && previous.equals(bytes); }
  finally { closeSync(fd); }
}

function reserve(core, row, b, type) {
  const { state, now, limits, usage } = core;
  let up = state.liveUploads.find(up => up.project === row.project && up.item === row.id && up.upload === b.upload);
  if (up && ['name', 'title', 'size', 'sha256', 'poster'].some(k => (up[k] ?? null) !== (b[k] ?? null))) fail(409, 'This upload already describes a different file.');
  if (up && up.type !== type) fail(409, 'This upload already describes a different type.');
  if (!up) {
    if (b.offset !== 0) fail(409, 'Start this Live upload at offset zero.');
    if (usage(row.project) + b.size > limits.project) fail(413, 'This project has reached its 2 GiB Live limit. Remove an item first.');
    const { data: _data, offset: _offset, ...facts } = b;
    up = { ...facts, project: row.project, item: row.id, type, received: 0, updatedAt: now() };
    state.liveUploads.push(up);
  }
  return up;
}

function finish(core, row, up, path) {
  const { state, markDirty, now, limits, disk, view, changed } = core;
  const bytes = readFileSync(path), format = liveFormat(bytes);
  if (hash(bytes) !== up.sha256 || !format || (up.type && format[0] !== up.type)) {
    rmSync(path, { force: true }); state.liveUploads = state.liveUploads.filter(v => v !== up); markDirty();
    fail(400, 'The file hash or its actual media type does not match.');
  }
  const target = disk(row, up.sha256);
  if (path !== target) renameSync(path, target);
  const entry = { id: randomUUID(), type: format[0], mime: format[1], title: up.title.trim() || readableName(up.name), at: now(), name: up.name,
    size: up.size, sha256: up.sha256, poster: up.poster || null, _upload: up.upload };
  row.entries.push(entry);
  if (row.entries.length > limits.entries) {
    const [old] = row.entries.splice(1, 1);
    for (const e of row.entries) if (e.poster === old.id) e.poster = null;
    if (!row.entries.some(e => e.sha256 === old.sha256)) rmSync(disk(row, old.sha256), { force: true });
  }
  state.liveUploads = state.liveUploads.filter(v => v !== up); changed(row);
  return { entry: view(row).entries.at(-1), offset: up.size, complete: true };
}

function upload(core, row, input) {
  const { markDirty, now, folder, partial, disk, view, uploadInput, matchPiece, reserve, finish } = core;
  const { b, bytes } = uploadInput(row, input);
  const completed = row.entries.find(e => e._upload === b.upload);
  if (completed) {
    if (completed.sha256 !== b.sha256 || completed.size !== b.size || !matchPiece(disk(row, completed.sha256), b.offset, bytes)) fail(409, 'This repeated piece differs from the saved file.');
    return { entry: view(row).entries.find(e => e.id === completed.id), offset: completed.size, complete: true };
  }
  const up = reserve(row, b, types.includes(input.type) ? input.type : null);
  mkdirSync(folder(row), { recursive: true, mode: 0o700 });
  let path = partial(up);
  if (!existsSync(path) && existsSync(disk(row, up.sha256))) copyFileSync(disk(row, up.sha256), path);
  if (b.offset < up.received) {
    if (b.offset + bytes.length > up.received || !matchPiece(path, b.offset, bytes)) fail(409, 'This repeated piece differs from the saved piece.');
  } else {
    if (b.offset !== up.received) fail(409, 'Send Live pieces in order.');
    const fd = openSync(path, existsSync(path) ? 'r+' : 'w', 0o600);
    try {
      let written = 0;
      while (written < bytes.length) written += writeSync(fd, bytes, written, bytes.length - written, b.offset + written);
      ftruncateSync(fd, up.received + bytes.length); fsyncSync(fd);
    } finally { closeSync(fd); }
    up.received += bytes.length;
  }
  up.updatedAt = now(); markDirty();
  if (up.received === up.size) return finish(row, up, path);
  return { offset: up.received, complete: false };
}

function read(core, row, query) {
  const { limits, disk } = core;
  const entry = row.entries.find(e => e.id === query.entry);
  if (!entry) fail(404, 'This Live file is no longer here.');
  const offset = Number(query.offset || 0), length = Number(query.length || limits.piece);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > entry.size || !Number.isSafeInteger(length) || length < 1 || length > limits.piece) fail(400, 'Read at most 2 MiB at a valid offset.');
  const bytes = Buffer.alloc(Math.min(length, entry.size - offset));
  const fd = openSync(disk(row, entry.sha256), 'r');
  try { readSync(fd, bytes, 0, bytes.length, offset); } finally { closeSync(fd); }
  return { data: bytes.toString('base64'), offset, size: entry.size, sha256: entry.sha256 };
}

const settingsPatch = z.object({ enabled: z.boolean().optional(), keepDays: z.union([z.literal(0), z.literal(7), z.literal(30)]).optional(), phone: z.boolean().optional() });
function setSettings(core, input) {
  const { state, markDirty, emit, now, changed } = core;
  const next = parse(settingsPatch, input);
  state.liveSettings = { ...state.liveSettings, ...next };
  if (!state.liveSettings.enabled) {
    for (const row of state.liveItems) {
      if (row.state !== 'running') continue;
      row.state = 'done'; row.endedAt = now(); changed(row);
    }
  }
  markDirty(); emit({ type: 'live.settings' });
  return { ...state.liveSettings };
}

const operations = { changed, remove, forget, sweep, item, update, usage, uploadInput, matchPiece, reserve, finish, upload, read, setSettings };

export function createLive({ state, dir, markDirty, stored, emit = () => {}, now = Date.now, limits = LIVE_LIMITS }) {
  state.liveItems ||= []; state.liveUploads ||= [];
  state.liveSettings ||= { enabled: true, keepDays: 30, phone: true };
  const settings = () => ({ ...state.liveSettings });
  const folder = row => join(dir, row.project, row.id || row.item);
  const partial = row => join(folder(row), `.upload-${hash(row.upload)}`);
  const disk = (row, sha) => join(folder(row), sha);
  const find = (project, id) => state.liveItems.find(row => row.project === project && row.id === id);
  const view = (row, log = true, person = '') => {
    const { _key, _seen, ...item } = row;
    const entries = item.entries.map(({ _upload, ...entry }) => entry);
    const result = { ...item, entries, seen: wasSeen(row, person) };
    if (!log) delete result.log;
    return structuredClone(result);
  };
  const core = { state, dir, markDirty, stored, emit, now, settings, limits, folder, partial, disk, find, view };
  for (const [name, operation] of Object.entries(operations)) core[name] = (...args) => operation(core, ...args);
  const { remove, forget, sweep, item, update, upload, read, setSettings } = core;
  const queues = new Map();
  function serial(project, fn) {
    const result = (queues.get(project) || Promise.resolve()).then(async () => {
      sweep(); try { return fn(); } finally { await stored(); }
    });
    const settled = result.catch(() => {}).finally(() => { if (queues.get(project) === settled) queues.delete(project); });
    queues.set(project, settled); return result;
  }
  return { setSettings, item, update, upload, read, remove, forget, sweep, serial, view, settings, lookup: find,
    seen: (...args) => markSeen(core, ...args),
    finished: (...args) => finished(core, ...args),
    list: (project, person) => state.liveItems.filter(row => row.project === project).sort((a, b) => b.startedAt - a.startedAt).map(row => view(row, false, person)),
    all: (canRead, person, includeUnseen = false) => state.liveItems.filter(row => canRead(row.project) && (row.state === 'running' || (row.state === 'done' && now() - row.endedAt < 3600e3) ||
      (includeUnseen && row.state !== 'running' && now() - row.endedAt < 30 * 86400e3 && !wasSeen(row, person))))
      .map(row => ({ project: row.project, id: row.id, title: row.title, state: row.state, step: row.step, progress: row.progress,
        kind: row.kind, rev: row.rev, endedAt: row.endedAt, seen: wasSeen(row, person),
        entries: row.entries.filter(e => e.type === 'image').slice(-1).map(({ _upload, ...entry }) => entry),
        poster: row.entries.findLast(e => e.type === 'image')?.id || null })),
  };
}
