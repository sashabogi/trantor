import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, existsSync, openSync, closeSync, readSync, writeSync, fsyncSync, readFileSync, renameSync, rmSync, ftruncateSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { countsAsSeen, markSeen, finished, all } from './live-seen.mjs';
import { quietSince, tellQuiet } from './live-quiet.mjs';

export const LIVE_LIMITS = Object.freeze({ file: 64 * 1024 * 1024, piece: 2 * 1024 * 1024, project: 2 * 1024 ** 3, entries: 500 });
const text = max => z.string().max(max).refine(v => !v.includes('\0'));
const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/).refine(v => v !== '.' && v !== '..');
const kinds = ['model', 'job', 'media', 'page'];
const types = ['image', 'model', 'film', 'sound'];
export const PUT_AWAY_REASONS = Object.freeze(['approved', 'chat', 'put_away', 'newer_round', 'card_done']);
// #19542 — a person's composed answer on the item: the choice, the words and the notes with their
// places as shares of the picture. Kept on the row so any device reads it after a reload.
const noteInput = z.object({ entry: identifier, picture: z.number().int().positive(), words: text(500),
  x: z.number().min(0).max(1), y: z.number().min(0).max(1),
  toX: z.number().min(0).max(1).optional(), toY: z.number().min(0).max(1).optional(),
  t: z.number().min(0).max(1).optional() });
export const liveAnswerInput = z.object({ text: text(4000).refine(v => v.trim().length > 0),
  choice: z.object({ picture: z.number().int().positive(), pick: z.enum(['this', 'not']) }).nullable().optional(),
  all: z.enum(['all_good', 'none']).nullable().optional(),
  ask: text(200).nullable().optional(),
  notes: z.array(noteInput).max(50).default([]) });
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
  group: text(40).nullable().optional(),
  card: z.number().int().positive().nullable().optional(),
  replaces: identifier.optional(),
  log: z.array(text(200)).max(500).optional(), quietAfter: z.number().int().positive().max(7 * 24 * 60).optional(),
});
const fileInput = z.object({ upload: identifier, name: text(255).min(1).refine(v => !/[\\/\r\n]/.test(v) && v !== '.' && v !== '..'),
  title: text(80).default(''), size: z.number().int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  offset: z.number().int().nonnegative(), data: z.string(), poster: identifier.nullable().optional(),
  role: z.enum(['version', 'part']).optional(), madeAt: z.union([z.number().int().positive(), z.string().max(60)]).optional(),
  changed: text(200).optional(), format: z.enum(['tall', 'wide']).nullable().optional(),
  versionOf: identifier.optional(), versionKey: text(80).optional() });
const readableName = name => {
  const words = name.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || name.trim() || 'Media';
  return (words.charAt(0).toUpperCase() + words.slice(1)).slice(0, 80);
};
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const parse = (schema, value) => { const p = schema.safeParse(value); if (!p.success) fail(400, 'Some Live fields are invalid or too long.'); return p.data; };

// #18964 — the library: groups, versions, marks. Groups a hub (or an agent) names; until then the
// group comes from the kind of what the item holds. Older rows simply lack the fields: every
// answer below derives them, so a base-version database reads right with no migration pass.
const KIND_GROUPS = Object.freeze({ film: 'Films', image: 'Pictures', sound: 'Sounds', model: 'Models' });
// #19385 — agents invent near-equal names for the app's pictures (Trantor screens, iPhone UI...);
// the library speaks of them all as "App". Films, Music, 3D, Pages and the rest keep their name.
const APP_GROUPS = new Set(['app', 'apps', 'picture', 'pictures', 'app picture', 'app pictures', 'screen', 'screens', 'trantor app', 'trantor screen', 'trantor screens', 'iphone ui']);
const canonicalGroup = name => APP_GROUPS.has(name.trim().toLowerCase()) ? 'App' : name;
// An entry some other entry names as its poster is no version and no part (#18964 round 2): it
// doesn't count, get a number, become current or name the group.
const posterIds = row => {
  const ids = new Set();
  for (const entry of row.entries || []) if (entry.poster) ids.add(entry.poster);
  return ids;
};
const derivedGroup = row => {
  if (row.group) return canonicalGroup(row.group);
  if (row.kind === 'page') return 'Pages';
  const posters = posterIds(row);
  const byArrival = [...(row.entries || [])].sort((a, b) => b.at - a.at);
  // A part (key picture, shot) must not rename the film: the group follows the newest version.
  const newest = byArrival.find(entry => versionOf(entry) && !posters.has(entry.id)) || byArrival.find(entry => !posters.has(entry.id));
  if (newest && KIND_GROUPS[newest.type]) return canonicalGroup(KIND_GROUPS[newest.type]);
  if (row.kind === 'model') return 'Models';
  return 'Other';
};
const madeAtMs = value => {
  if (value === undefined) return null;
  // The file schema already pinned the shape: a number is milliseconds, a string a date.
  const numeric = Number.isFinite(value);
  if (!numeric && !/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(value.trim()))
    fail(400, 'madeAt as text needs a time zone, for example "2026-12-28T14:00-05:00", or send milliseconds.');
  const ms = numeric ? value : Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) fail(400, 'madeAt must be a real time, as milliseconds or a date the hub can parse.');
  return Math.round(ms);
};
const versionOf = entry => (entry.role || 'version') === 'version';
// Entries read in the one true order: madeAt, then arrival. Version groups share a versionKey (the
// hub gives every version entry one; a sender may name it to pair tall and wide); the number is the
// place of the group's madeAt, oldest first.
function versionInfo(row) {
  const byTime = [...(row.entries || [])].sort((a, b) => (a.madeAt ?? a.at) - (b.madeAt ?? b.at) || a.at - b.at);
  const posters = posterIds(row);
  const groups = new Map();
  for (const entry of byTime) {
    if (!versionOf(entry) || posters.has(entry.id)) continue;
    const key = entry.versionKey || entry.id;
    if (!groups.has(key)) groups.set(key, { key, madeAt: entry.madeAt ?? entry.at, firstAt: entry.at, entries: [] });
    const group = groups.get(key);
    group.entries.push(entry);
    group.madeAt = Math.min(group.madeAt, entry.madeAt ?? entry.at);
    group.firstAt = Math.min(group.firstAt, entry.at);
  }
  const ordered = [...groups.values()].sort((a, b) => a.madeAt - b.madeAt || a.firstAt - b.firstAt);
  const versionOfEntry = new Map();
  ordered.forEach((group, index) => { group.version = index + 1; for (const entry of group.entries) versionOfEntry.set(entry.id, index + 1); });
  return { byTime, ordered, versionOfEntry };
}
const currentEntry = (row, info) => {
  const posters = posterIds(row);
  if (row.current) { const chosen = (row.entries || []).find(entry => entry.id === row.current); if (chosen && !posters.has(chosen.id)) return chosen; }
  return info.ordered.at(-1)?.entries.at(-1) || null;
};
const isAfterApproval = (row, entry) => row.mark === 'approved' && Boolean(entry._afterApproval || (row.markAt && entry.at > row.markAt));
const countNewSinceApproval = (row, posters = posterIds(row)) => row.mark === 'approved'
  ? (row.entries || []).filter(entry => !posters.has(entry.id) && isAfterApproval(row, entry)).length : 0;
const isAfterPutAway = (row, entry) => Boolean(row.putAway && row.mark !== 'approved' && (entry._afterPutAway || (row.putAway.at && entry.at > row.putAway.at)));
const countNewSincePutAway = (row, posters = posterIds(row)) => row.putAway && row.mark !== 'approved'
  ? (row.entries || []).filter(entry => !posters.has(entry.id) && isAfterPutAway(row, entry)).length : 0;
export const LIBRARY_PAGE = 100;
// The way back to today's version (a9b7dde): strip every new field, keep every file, entry, log
// and title. New-shape rows come out exactly as the base wrote them, so nothing reads wrong after.
export function downgradeLiveState(state) {
  const stripEntry = entry => { const { role, madeAt, changed, format, versionKey, _afterApproval, _afterPutAway, ...rest } = entry; return rest; };
  state.liveItems = (state.liveItems || []).map(row => {
    const { group, mark, markAt, markBy, waitReason, askedAt, broughtBackAt, putAway, chatAnswer, card, replaces, replacedBy, current, answer, ...rest } = row;
    return { ...rest, entries: (row.entries || []).map(stripEntry) };
  });
  delete state.liveBuilds;
  return state;
}
// GET /live/library: the project's things without logs. Counts per group and per mark follow the
// search words only, so the facets stay put while one of them is chosen.
const libraryQuery = z.object({ q: z.string().optional(), group: z.string().optional(),
  mark: z.string().optional(), app: z.string().optional(), shelf: z.enum(['active', 'done', 'all']).optional() }).passthrough();
function library(core, project, rawQuery = {}) {
  const { state, inApp } = core;
  parse(identifier, project);
  const query = parse(libraryQuery, rawQuery);
  const q = query.q?.trim() ? query.q.trim().toLowerCase() : '';
  const group = query.group?.trim() || '';
  const mark = ['waits', 'approved', 'old'].includes(query.mark) ? query.mark : '';
  // ?app=in keeps only what an app already has, ?app=out what no build has yet.
  const app = query.app === 'in' || query.app === 'out' ? query.app : '';
  const shelf = query.shelf || 'active';
  const summary = row => {
    const info = versionInfo(row);
    const posters = posterIds(row);
    const current = currentEntry(row, info);
    const strip = entry => { const { _upload, _afterApproval, _afterPutAway, ...rest } = entry;
      return { role: 'version', madeAt: entry.at, changed: '', format: null, ...rest }; };
    // The poster as the Mac can show it: the entry itself, not another read per row.
    const posterEntry = current?.poster ? (row.entries || []).find(entry => entry.id === current.poster) : null;
    return { id: row.id, title: row.title, by: row.by, kind: row.kind, state: row.state, group: derivedGroup(row),
      mark: row.mark ?? null, markAt: row.markAt ?? null, markBy: row.markBy ?? '', waitReason: row.waitReason || '',
      newSinceApproval: countNewSinceApproval(row, posters), newSincePutAway: countNewSincePutAway(row, posters),
      putAway: row.putAway ? structuredClone(row.putAway) : null,
      chatAnswer: row.chatAnswer ? structuredClone(row.chatAnswer) : null,
      card: row.card ?? null, replaces: row.replaces ?? null, replacedBy: row.replacedBy ?? null,
      updatedAt: row.updatedAt,
      versions: info.ordered.length, files: (row.entries || []).length, current: current ? strip(current) : null,
      poster: posterEntry ? { id: posterEntry.id, size: posterEntry.size, sha256: posterEntry.sha256, mime: posterEntry.mime, type: posterEntry.type, name: posterEntry.name } : null,
      inApp: inApp(row) };
  };
  const searched = state.liveItems.filter(row => row.project === project &&
    (!q || row.title.toLowerCase().includes(q) || row.id.toLowerCase().includes(q) || (row.by || '').toLowerCase().includes(q)));
  const counts = { groups: {}, marks: { waits: 0, approved: 0, old: 0 }, putAway: 0 };
  for (const row of searched) {
    if (row.putAway) {
      counts.putAway += 1;
      continue;
    }
    const g = derivedGroup(row);
    if (g) counts.groups[g] = (counts.groups[g] || 0) + 1;
    if (row.mark) counts.marks[row.mark] = (counts.marks[row.mark] || 0) + 1;
  }
  const chosen = searched.filter(row => (!group || derivedGroup(row) === group) && (!mark || (row.mark ?? null) === mark) &&
    (!app || (app === 'in') === Boolean(inApp(row))) &&
    (shelf === 'all' || (shelf === 'done' ? Boolean(row.putAway) : !row.putAway)));
  chosen.sort((a, b) => b.updatedAt - a.updatedAt);
  const page = Math.max(1, Math.floor(Number(query.page)) || 1);
  return { items: chosen.slice((page - 1) * LIBRARY_PAGE, page * LIBRARY_PAGE).map(summary), page, perPage: LIBRARY_PAGE,
    total: chosen.length, pages: Math.max(1, Math.ceil(chosen.length / LIBRARY_PAGE)), counts,
    now: searched.filter(row => row.state === 'running' && !row.putAway).slice(0, LIBRARY_PAGE).map(summary) };
}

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

const seenByPerson = row => Boolean(row?._seen?.length || row?.mark === 'approved' || row?.chatAnswer);
const replacementReady = row => Boolean(
  row &&
  row.state === 'done' &&
  (row.entries || []).length > 0 &&
  (seenByPerson(row) || (row.mark === 'waits' && !row.putAway))
);
function reconcileReplacement(core, newer, actorName = 'hub') {
  if (!newer?.replaces) return;
  const prior = core.find(newer.project, newer.replaces);
  if (!prior) return;
  if (replacementReady(newer)) {
    if (!prior.putAway && !prior.broughtBackAt && prior.state !== 'running' && core.settings().autoPutAway !== false) {
      prior.putAway = { by: actorName || 'hub', at: core.now(), reason: 'newer_round', detail: (newer.title || newer.id).slice(0, 200), replacedBy: newer.id };
      core.changed(prior);
    }
  } else if (prior.putAway?.reason === 'newer_round' && (!prior.putAway.replacedBy || prior.putAway.replacedBy === newer.id)) {
    delete prior.putAway;
    core.changed(prior);
  }
}

function remove(core, project, id) {
  const { state, folder, find, changed } = core;
  const row = find(project, id);
  if (!row) return;
  const prior = row.replaces ? find(project, row.replaces) : null;
  const unseen = !seenByPerson(row);
  state.liveItems = state.liveItems.filter(item => item !== row);
  state.liveUploads = state.liveUploads.filter(up => up.project !== project || up.item !== id);
  // The item leaves its builds. What else a build has stays known, and a build left empty goes.
  state.liveBuilds = (state.liveBuilds || []).flatMap(build => {
    if (build.project !== project || !build.has.some(h => h.id === id)) return [build];
    const has = build.has.filter(h => h.id !== id);
    return has.length ? [{ ...build, has }] : [];
  });
  rmSync(folder(row), { recursive: true, force: true }); changed(row);
  if (prior) {
    if (prior.replacedBy === id) delete prior.replacedBy;
    if (unseen && prior.putAway?.reason === 'newer_round' && (!prior.putAway.replacedBy || prior.putAway.replacedBy === id)) {
      delete prior.putAway;
    }
    changed(prior);
  }
}

function forget(core, project) {
  const { state, remove } = core;
  for (const item of state.liveItems.filter(item => item.project === project)) remove(project, item.id);
  state.liveBuilds = (state.liveBuilds || []).filter(build => build.project !== project);
}

const settledAt = row => row.putAway?.at || (row.mark === 'approved' ? row.markAt : null) || row.chatAnswer?.at || row.endedAt;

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
    tellQuiet(core, row);
    // Never delete a waiting item or one brought back by hand; retention counts from settlement.
    const since = settledAt(row);
    if (days && row.endedAt !== null && row.mark !== 'waits' && !row.broughtBackAt && since !== null && now() - since >= days * 86400e3) {
      remove(row.project, row.id);
    }
  }
}

function item(core, project, id) {
  const { find } = core;
  parse(identifier, project); parse(identifier, id);
  const row = find(project, id); if (!row) fail(404, 'This Live item is no longer here.'); return row;
}

function itemMatchesCard(row, card) {
  if (!card || row.project !== card.project) return false;
  if (row.card && row.card === card.id) return true;
  if (new RegExp(`(?:^|[^0-9])#${card.id}(?![0-9])`).test(row.title || '')) return true;
  if (row.id && row.id.length >= 8) {
    if (String(card.checked || '').includes(row.id)) return true;
    if (Array.isArray(card.notes) && card.notes.some(n => String(n?.text || '').includes(row.id))) return true;
    if (Array.isArray(card.checklist) && card.checklist.some(c => String(c?.evidence || '').includes(row.id))) return true;
  }
  return false;
}

function matchingDoneCard(state, row) {
  return (state.tasks || []).find(t => t.status === 'done' && itemMatchesCard(row, t)) || null;
}

function onCardDone(core, card, actor = {}) {
  const { state, now, changed, settings } = core;
  if (!card || card.status !== 'done' || settings().autoPutAway === false) return [];
  const shelved = [];
  for (const row of state.liveItems) {
    if (row.putAway || row.state === 'running' || row.mark === 'waits' || !itemMatchesCard(row, card)) continue;
    if (row.broughtBackAt && (card.updated ?? 0) <= row.broughtBackAt) continue;
    row.putAway = { by: actor.by || 'hub', at: now(), reason: 'card_done', detail: `#${card.id}` };
    changed(row);
    shelved.push(row.id);
  }
  return shelved;
}

function update(core, project, input, actor) {
  const { state, now, view, changed, find } = core;
  parse(identifier, project);
  if (input.id) parse(identifier, input.id);
  let row = input.id ? find(project, input.id) : null;
  const fields = parse(patch, input);
  if (kinds.includes(input.kind)) fields.kind = input.kind;
  if ((fields.url || row?.url) && (fields.kind || row?.kind || 'job') !== 'page') fail(400, 'Only a page can have a Live URL.');
  let prior = null;
  if (fields.replaces) {
    prior = find(project, fields.replaces);
    if (!prior || prior === row) fail(400, 'replaces must name another existing Live item in this project.');
    if (!actor.mayReplaceAny && prior._key && actor.key && prior._key !== actor.key) {
      fail(403, 'Only the same maker, project orchestrator or owner can replace this Live item.');
    }
  }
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
  if (row.state !== 'running') {
    row.endedAt ??= now();
    if (!row.putAway && !row.broughtBackAt && core.settings().autoPutAway !== false) {
      if (row.mark === 'approved') row.putAway = { by: row.markBy || actor.name || '', at: now(), reason: 'approved', detail: '' };
      else if (row.chatAnswer && row.mark !== 'waits') row.putAway = { by: row.chatAnswer.by || actor.name || '', at: now(), reason: 'chat', detail: row.chatAnswer.text.slice(0, 200) };
      else if (row.replacedBy) {
        const newer = find(project, row.replacedBy);
        if (replacementReady(newer)) {
          row.putAway = { by: actor.name || 'hub', at: now(), reason: 'newer_round', detail: (newer?.title || row.replacedBy).slice(0, 200), replacedBy: newer.id };
        }
      } else if (row.mark !== 'waits') {
        const doneCard = matchingDoneCard(state, row);
        if (doneCard) row.putAway = { by: actor.name || 'hub', at: now(), reason: 'card_done', detail: `#${doneCard.id}` };
      }
    }
  } else row.endedAt = null;
  if (prior) {
    prior.replacedBy = row.id;
    changed(prior);
  }
  changed(row);
  if (row.replaces) reconcileReplacement(core, row, actor.name || 'hub');
  return { item: view(row) };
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
  b.madeAt = madeAtMs(b.madeAt);
  if (b.versionOf && !row.entries.some(e => e.id === b.versionOf)) fail(400, 'versionOf must name an entry of this item.');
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
    // No file is ever dropped: decide the item limit before a byte is on disk, so a refusal
    // at 500 files can never take bytes a kept entry still uses (#18964 round 2).
    if ((row.entries || []).length >= limits.entries) fail(413, `This item has reached its ${limits.entries} file limit. Start a new item and go on.`);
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
  // Everything that can refuse decides here, before the rename: from this point on only the
  // partial file is ever removed, never a path another entry may use (#18964 round 2).
  if (row.entries.length >= limits.entries) {
    rmSync(path, { force: true }); state.liveUploads = state.liveUploads.filter(v => v !== up); markDirty();
    fail(413, `This item has reached its ${limits.entries} file limit. Start a new item and go on.`);
  }
  const role = up.role || 'version';
  let madeAt = up.madeAt ?? now(), versionKey = up.versionKey || null;
  if (up.versionOf) {
    // --version-of: this file joins that entry's version, it shares its key and madeAt.
    const anchor = row.entries.find(e => e.id === up.versionOf);
    if (!anchor) { rmSync(path, { force: true }); state.liveUploads = state.liveUploads.filter(v => v !== up); markDirty(); fail(400, 'versionOf must name an entry of this item.'); }
    if (versionOf(anchor)) { versionKey = anchor.versionKey || (anchor.versionKey = anchor.id); madeAt = anchor.madeAt ?? anchor.at; }
  }
  const target = disk(row, up.sha256);
  if (path !== target) {
    // The same bytes under a new upload keep the kept file; the partial is the duplicate.
    if (existsSync(target)) rmSync(path, { force: true }); else renameSync(path, target);
  }
  const entry = { id: randomUUID(), type: format[0], mime: format[1], title: up.title.trim() || readableName(up.name), at: now(), name: up.name,
    size: up.size, sha256: up.sha256, poster: up.poster || null, _upload: up.upload,
    role, madeAt, changed: up.changed?.trim() || '', format: up.format || null, versionKey: role === 'version' ? (versionKey || undefined) : undefined };
  if (entry.versionKey === undefined) delete entry.versionKey;
  // Adding files to an approved or put-away thing keeps it settled and counts what arrived after.
  if (row.mark === 'approved') entry._afterApproval = true;
  else if (row.putAway) entry._afterPutAway = true;
  row.entries.push(entry);
  state.liveUploads = state.liveUploads.filter(v => v !== up); changed(row);
  if (row.replaces) reconcileReplacement(core, row, row.by || 'hub');
  return { entry: view(row).entries.find(e => e.id === entry.id), offset: up.size, complete: true };
}

function upload(core, row, input, actor = {}) {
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
  if (up.received === up.size) return finish(row, up, path, actor);
  return { offset: up.received, complete: false };
}

function build(core, project, input, actor) {
  const { state, now, markDirty, find, emit } = core;
  parse(identifier, project);
  const b = parse(buildInput, input);
  state.liveBuilds ||= [];
  // A build has items at a version; a sender may name only the item and the hub records its
  // current version.
  const has = b.has.map(h => {
    if (h.version) return h;
    const row = find(project, h.id);
    if (!row) fail(400, `This project has no Live item ${h.id}.`);
    const info = versionInfo(row);
    const current = currentEntry(row, info);
    return { id: h.id, version: current ? info.versionOfEntry.get(current.id) || 1 : 0 };
  });
  state.liveBuilds.push({ project, name: b.name, app: b.app || '', has, at: now(), by: actor.name || '' });
  // Kept per project, the newest 200.
  const mine = state.liveBuilds.filter(v => v.project === project);
  if (mine.length > 200) {
    const drop = new Set(mine.slice(0, mine.length - 200));
    state.liveBuilds = state.liveBuilds.filter(v => !drop.has(v));
  }
  markDirty();
  // One word is enough: the open screens read their lists again.
  const row = has.map(h => find(project, h.id)).find(Boolean);
  if (row) emit({ type: 'live.updated', project, id: row.id, rev: row.rev, state: row.state });
  return { ok: true, kept: state.liveBuilds.filter(v => v.project === project).length };
}

function mark(core, project, input, actor) {
  const { find, now, changed, settings } = core;
  parse(identifier, project);
  const row = find(project, input.id || input.item || '');
  if (!row) fail(404, 'This Live item is no longer here.');
  const fields = parse(z.object({ mark: z.enum(['waits', 'approved', 'old']).nullable().optional(), reason: text(200).optional(), current: identifier.nullable().optional() }), input);
  if ('mark' in fields) {
    for (const entry of row.entries || []) { delete entry._afterApproval; delete entry._afterPutAway; }
    if (fields.mark === null) {
      row.mark = null; row.markAt = null; row.markBy = ''; delete row.waitReason;
      if (row.putAway?.reason === 'approved') delete row.putAway;
    } else {
      row.mark = fields.mark; row.markAt = now(); row.markBy = actor.name || '';
      const why = fields.mark === 'waits' ? (fields.reason?.trim() || '') : '';
      if (why) row.waitReason = why; else delete row.waitReason;
      if (fields.mark === 'approved') {
        delete row.chatAnswer;
        delete row.broughtBackAt;
        if (row.state !== 'running' && settings().autoPutAway !== false) {
          row.putAway = { by: actor.name || '', at: now(), reason: 'approved', detail: '' };
        }
      } else if (fields.mark === 'waits') {
        row.askedAt = row.markAt;
        delete row.chatAnswer;
        delete row.broughtBackAt;
        delete row.putAway;
      }
    }
  }
  if ('current' in fields) {
    if (fields.current !== null && !row.entries.some(e => e.id === fields.current)) fail(400, 'current must name an entry of this item.');
    row.current = fields.current;
  }
  changed(row);
  if (row.replaces) reconcileReplacement(core, row, actor.name || 'hub');
  return { item: core.view(row) };
}

function putAway(core, project, input, actor) {
  const { find, now, changed } = core;
  parse(identifier, project);
  const row = find(project, input.id || input.item || '');
  if (!row) fail(404, 'This Live item is no longer here.');
  const fields = parse(z.object({ reason: z.enum(PUT_AWAY_REASONS).default('put_away'), detail: text(200).optional() }), input);
  for (const entry of row.entries || []) delete entry._afterPutAway;
  delete row.broughtBackAt;
  row.putAway = { by: actor.name || '', at: now(), reason: fields.reason, detail: fields.detail?.trim() || '' };
  changed(row);
  if (row.replaces) reconcileReplacement(core, row, actor.name || 'hub');
  return { item: core.view(row) };
}

function bringBack(core, project, input) {
  const { find, now, changed } = core;
  parse(identifier, project);
  const row = find(project, input.id || input.item || '');
  if (!row) fail(404, 'This Live item is no longer here.');
  for (const entry of row.entries || []) delete entry._afterPutAway;
  delete row.putAway;
  row.broughtBackAt = now();
  changed(row);
  if (row.replaces) reconcileReplacement(core, row, 'hub');
  return { item: core.view(row) };
}

function answer(core, project, input, actor = {}) {
  const { find, now, changed } = core;
  parse(identifier, project);
  const row = find(project, input.id || input.item || '');
  if (!row) fail(404, 'This Live item is no longer here.');
  const fields = parse(liveAnswerInput, input.answer ?? input);
  row.answer = { ...fields, text: fields.text.trim(), by: actor.name || '', at: now() };
  changed(row);
  if (row.replaces) reconcileReplacement(core, row, actor.name || 'hub');
  return { item: core.view(row) };
}

function answered(core, project, input, actor = {}) {
  const { find, now, changed, settings } = core;
  parse(identifier, project);
  const row = find(project, input.id || input.item || '');
  if (!row) fail(404, 'This Live item is no longer here.');
  const fields = parse(z.object({
    text: text(500).refine(v => v.trim().length > 0),
    at: z.number().int().positive().optional(),
    by: text(120).optional(),
  }), input);
  const words = fields.text.trim();
  const when = fields.at ?? now();
  const who = fields.by?.trim() || actor.name || '';
  row.chatAnswer = { text: words, at: when, by: who };
  delete row.waitReason;
  delete row.broughtBackAt;
  if (row.mark === 'waits') { row.mark = null; row.markAt = null; row.markBy = ''; }
  if (row.state !== 'running' && settings().autoPutAway !== false) {
    row.putAway = { by: actor.name || who || 'hub', at: now(), reason: 'chat', detail: words.slice(0, 200) };
  }
  changed(row);
  if (row.replaces) reconcileReplacement(core, row, actor.name || who || 'hub');
  return { item: core.view(row) };
}

const CHAT_YES = /^\s*looks\s+good\s*:\s*([^\r\n]+?)\s*$/i;
const SEEN_REQUESTS_CAP = 2000;

function chatLineNewerThan(row, lineAt) {
  const created = Number(row.startedAt) || 0;
  const lastAsk = Math.max(Number(row.askedAt) || 0, row.mark === 'waits' ? (Number(row.markAt) || 0) : 0);
  const broughtBack = Number(row.broughtBackAt) || 0;
  return lineAt > Math.max(created, lastAsk, broughtBack);
}

const isSettledRow = row => Boolean(row.putAway || row.mark === 'approved' || row.chatAnswer);

// Called ONLY at the moment a person sends a typed line (app /live/chat-sent, phone prompt, hub send).
// Transcripts never settle anything; retries with the same requestId count once.
function settleFromChat(core, project, rawText, { by = '', at, requestId = '' } = {}) {
  const lineAt = Number(at);
  if (!Number.isFinite(lineAt) || lineAt <= 0) return [];
  const reqId = String(requestId || '').trim();
  if (reqId) {
    if (core.seenRequests.has(reqId)) return [];
    core.seenRequests.add(reqId);
    if (core.seenRequests.size > SEEN_REQUESTS_CAP) core.seenRequests.delete(core.seenRequests.values().next().value);
  }
  const trimmedRaw = String(rawText || '').trim();
  const match = CHAT_YES.exec(trimmedRaw);
  if (!match) return [];
  const rest = match[1].trim();
  if (!rest) return [];
  const exactNeedle = rest.toLowerCase();
  const bareNeedle = rest.replace(/[.!]$/, '').trim().toLowerCase();
  const exact = core.state.liveItems.filter(row => {
    if (row.project !== project) return false;
    const cleanTitle = String(row.title || '').trim().toLowerCase();
    return cleanTitle.length >= 2 && (cleanTitle === exactNeedle || cleanTitle === bareNeedle);
  });
  const chosen = exact
    .filter(row => !isSettledRow(row) && chatLineNewerThan(row, lineAt))
    .sort((a, b) => Number(b.mark === 'waits') - Number(a.mark === 'waits') || b.updatedAt - a.updatedAt)[0] || null;
  if (!chosen) return [];
  return [answered(core, project, { id: chosen.id, text: trimmedRaw.slice(0, 500), at: Math.round(lineAt), by }, { name: by || 'chat' }).item];
}

function done(core, canRead, person, rawQuery = {}) {
  const { state, view } = core;
  const query = parse(z.object({ q: z.string().optional(), project: z.string().optional(), limit: z.union([z.number(), z.string()]).optional() }).passthrough(), rawQuery);
  const q = query.q?.trim().toLowerCase() || '';
  const onlyProject = query.project?.trim() || '';
  const limit = Math.min(200, Math.max(1, Math.floor(Number(query.limit)) || 100));
  const rows = state.liveItems.filter(row => {
    if (!row.putAway || !canRead(row.project)) return false;
    if (onlyProject && row.project !== onlyProject) return false;
    if (!q) return true;
    return row.title.toLowerCase().includes(q) || row.id.toLowerCase().includes(q) ||
      (row.by || '').toLowerCase().includes(q) || row.project.toLowerCase().includes(q) ||
      (row.putAway.reason || '').toLowerCase().includes(q) || (row.putAway.detail || '').toLowerCase().includes(q);
  });
  rows.sort((a, b) => (b.putAway?.at ?? b.updatedAt) - (a.putAway?.at ?? a.updatedAt) || a.id.localeCompare(b.id));
  const hasNew = rows.some(row => (countNewSinceApproval(row) > 0 || countNewSincePutAway(row) > 0) && !countsAsSeen(core, row, person));
  return { items: rows.slice(0, limit).map(row => view(row, false, person, false)), total: rows.length, hasNew };
}

function moveFile(core, project, input, actor, mayChange = () => true) {
  const { state, find, folder, disk, changed, limits, markDirty, view } = core;
  parse(identifier, project);
  const b = parse(z.object({ from: identifier, to: identifier }), input);
  const source = state.liveItems.find(row => row.project === project && (row.entries || []).some(e => e.id === b.from));
  if (!source) fail(404, 'No entry with this id lives in this project.');
  const target = find(project, b.to);
  if (!target) fail(404, 'The target item is no longer here.');
  if (target === source) fail(400, 'That entry already lives in this item.');
  if (!mayChange(source) || !mayChange(target)) fail(403, 'Only the maker, project orchestrator or owner can move this file.');
  // The film's poster goes with it: the picture itself, or a copy when another film here still uses it.
  const film = source.entries.find(e => e.id === b.from);
  const moving = [b.from];
  const posterEntry = film?.poster ? source.entries.find(e => e.id === film.poster) : null;
  const shared = posterEntry && source.entries.some(e => e.id !== b.from && e.poster === posterEntry.id);
  if (posterEntry && !shared) moving.push(posterEntry.id);
  if ((target.entries || []).length + moving.length + (shared ? 1 : 0) > limits.entries) fail(413, `This item has reached its ${limits.entries} file limit. Start a new item and go on.`);
  const moved = [];
  for (const id of moving) {
    const at = source.entries.findIndex(e => e.id === id);
    if (at >= 0) moved.push(source.entries.splice(at, 1)[0]);
  }
  if (shared) {
    const { _upload, ...facts } = posterEntry, copy = { ...facts, id: randomUUID() };
    film.poster = copy.id;
    moved.push(copy);
  }
  for (const entry of moved) target.entries.push(entry);
  mkdirSync(folder(target), { recursive: true, mode: 0o700 });
  for (const entry of moved) {
    const fromPath = disk(source, entry.sha256), toPath = disk(target, entry.sha256);
    if (fromPath === toPath) continue;
    // A twin left in the source still reads these bytes: copy, never take.
    const twin = source.entries.some(e => e.sha256 === entry.sha256);
    if (existsSync(toPath)) { if (!twin) rmSync(fromPath, { force: true }); }
    else if (twin) copyFileSync(fromPath, toPath);
    else renameSync(fromPath, toPath);
  }
  for (const e of source.entries) if (moving.includes(e.poster)) e.poster = null;
  // The source must not point at what it no longer holds.
  if (moving.includes(source.current)) source.current = null;
  changed(source); changed(target); markDirty();
  return { ok: true, from: source.id, to: target.id, entry: view(target).entries.find(e => e.id === b.from) };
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

const settingsPatch = z.object({ enabled: z.boolean().optional(), keepDays: z.union([z.literal(0), z.literal(7), z.literal(30)]).optional(), phone: z.boolean().optional(), autoPutAway: z.boolean().optional() });
const buildInput = z.object({ name: text(40).min(1), app: text(40).optional(), has: z.array(z.object({ id: identifier, version: z.number().int().positive().optional() })).max(10000).default([]) });
function setSettings(core, input) {
  const { state, markDirty, emit, now, changed } = core;
  const next = parse(settingsPatch, input);
  state.liveSettings = { enabled: true, keepDays: 30, phone: true, autoPutAway: true, ...state.liveSettings, ...next };
  if (!state.liveSettings.enabled) {
    for (const row of state.liveItems) {
      if (row.state !== 'running') continue;
      row.state = 'done'; row.endedAt = now(); changed(row);
    }
  }
  markDirty(); emit({ type: 'live.settings' });
  return { ...state.liveSettings };
}

function tidyReasonFor(core, row) {
  const { state, find } = core;
  if (row.mark === 'waits') return null;
  if (row.mark === 'approved') return { reason: 'approved', reasonAt: row.markAt ?? row.updatedAt, detail: '' };
  if (row.chatAnswer) return { reason: 'chat', reasonAt: row.chatAnswer.at ?? row.updatedAt, detail: row.chatAnswer.text.slice(0, 200) };
  if (row.replacedBy) {
    const newer = find(row.project, row.replacedBy);
    if (replacementReady(newer)) {
      return { reason: 'newer_round', reasonAt: row.markAt ?? row.updatedAt, detail: (newer?.title || row.replacedBy || '').slice(0, 200) };
    }
  }
  if (row.mark === 'old') {
    return { reason: 'newer_round', reasonAt: row.markAt ?? row.updatedAt, detail: '' };
  }
  const doneCard = matchingDoneCard(state, row);
  if (doneCard) return { reason: 'card_done', reasonAt: doneCard.updated ?? row.updatedAt, detail: `#${doneCard.id}` };
  return null;
}

function tidyCandidates(core, canRead) {
  const { state } = core;
  const rows = [];
  for (const row of state.liveItems) {
    if (row.putAway || row.state === 'running' || !canRead(row.project)) continue;
    const hit = tidyReasonFor(core, row);
    if (hit) rows.push({ row, ...hit });
  }
  rows.sort((a, b) => a.row.project.localeCompare(b.row.project) || b.row.updatedAt - a.row.updatedAt || a.row.id.localeCompare(b.row.id));
  return rows;
}

function tidyPreview(core, canRead) {
  const candidates = tidyCandidates(core, canRead);
  const items = candidates.map(({ row, reason, reasonAt, detail }) => {
    const info = versionInfo(row);
    const posters = posterIds(row);
    const current = currentEntry(row, info) || info.byTime.filter(e => !posters.has(e.id)).at(-1) || null;
    const posterEntry = current?.poster ? (row.entries || []).find(entry => entry.id === current.poster) : null;
    const strip = entry => { const { _upload, _afterApproval, _afterPutAway, ...rest } = entry;
      return { role: 'version', madeAt: entry.at, changed: '', format: null, ...rest }; };
    return {
      project: row.project, id: row.id, title: row.title, by: row.by, kind: row.kind,
      updatedAt: row.updatedAt, endedAt: row.endedAt,
      mark: row.mark ?? null, markAt: row.markAt ?? null, markBy: row.markBy ?? '',
      reason, reasonAt, detail,
      files: (row.entries || []).length,
      current: current ? strip(current) : null,
      poster: posterEntry ? { id: posterEntry.id, size: posterEntry.size, sha256: posterEntry.sha256, mime: posterEntry.mime, type: posterEntry.type, name: posterEntry.name } : null,
    };
  });
  return { items, total: items.length, projects: new Set(items.map(i => i.project)).size };
}

const refPair = z.object({ project: identifier, id: identifier });
function tidyApply(core, canRead, input = {}, actor = {}) {
  const { now, changed } = core;
  const fields = parse(z.object({ keep: z.array(refPair).max(1000).optional(), items: z.array(refPair).max(1000).optional() }), input || {});
  const key = (project, id) => `${project}\0${id}`;
  const keepSet = new Set((fields.keep || []).map(p => key(p.project, p.id)));
  const onlySet = fields.items ? new Set(fields.items.map(p => key(p.project, p.id))) : null;
  const candidates = tidyCandidates(core, canRead).filter(({ row }) => {
    const k = key(row.project, row.id);
    if (keepSet.has(k)) return false;
    if (onlySet && !onlySet.has(k)) return false;
    return true;
  });
  const batchId = randomUUID();
  const moved = [];
  for (const { row, reason, detail } of candidates) {
    delete row.broughtBackAt;
    row.putAway = { by: actor.name || '', at: now(), reason, detail, batchId };
    changed(row);
    moved.push({ project: row.project, id: row.id, title: row.title, reason });
  }
  return { ok: true, batchId, count: moved.length, items: moved };
}

function tidyUndo(core, canRead, input = {}, actor = {}) {
  const { state, now, changed } = core;
  const fields = parse(z.object({ batchId: identifier.optional() }), input || {});
  let batchId = fields.batchId || '';
  if (!batchId) {
    const latest = state.liveItems
      .filter(row => row.putAway?.batchId && canRead(row.project) && (!actor.name || row.putAway.by === actor.name))
      .sort((a, b) => (b.putAway?.at ?? 0) - (a.putAway?.at ?? 0))[0];
    batchId = latest?.putAway?.batchId || '';
  }
  if (!batchId) return { ok: true, batchId: '', count: 0, items: [] };
  const restored = [];
  for (const row of state.liveItems) {
    if (!canRead(row.project) || row.putAway?.batchId !== batchId) continue;
    for (const entry of row.entries || []) delete entry._afterPutAway;
    delete row.putAway;
    row.broughtBackAt = now();
    changed(row);
    restored.push({ project: row.project, id: row.id, title: row.title });
  }
  return { ok: true, batchId, count: restored.length, items: restored };
}

const operations = { changed, remove, forget, sweep, item, update, usage, uploadInput, matchPiece, reserve, finish, upload, read, mark, putAway, bringBack, answer, answered, settleFromChat, onCardDone, reconcileReplacement, build, moveFile, setSettings };

export function createLive({ state, dir, markDirty, stored, emit = () => {}, now = Date.now, limits = LIVE_LIMITS }) {
  state.liveItems ||= []; state.liveUploads ||= []; state.liveReaders ||= {};
  state.liveSettings ||= { enabled: true, keepDays: 30, phone: true, autoPutAway: true };
  const settings = () => ({ enabled: true, keepDays: 30, phone: true, autoPutAway: true, ...state.liveSettings });
  state.liveBuilds ||= [];
  // The newest build of this project that has this item answers as its inApp.
  const inApp = row => {
    const builds = state.liveBuilds.filter(v => v.project === row.project);
    for (let i = builds.length - 1; i >= 0; i--) {
      const hit = builds[i].has.find(h => h.id === row.id);
      if (hit) return { build: builds[i].name, since: builds[i].at, version: hit.version };
    }
    return null;
  };
  const folder = row => join(dir, row.project, row.id || row.item);
  const partial = row => join(folder(row), `.upload-${hash(row.upload)}`);
  const disk = (row, sha) => join(folder(row), sha);
  const find = (project, id) => state.liveItems.find(row => row.project === project && row.id === id);
  // #19542: an open question with named choices, put to a person, on the card this item names.
  const askOf = row => {
    const card = (state.tasks || []).find(task => itemMatchesCard(row, task));
    if (!card) return null;
    const request = (state.requests || []).find(r => r.type === 'question' && r.state === 'open' && r.project === row.project &&
      r.card === card.id && Array.isArray(r.options) && r.options.length >= 2 && r.options.length <= 4);
    if (!request) return null;
    return { id: request.ref, to: request.asker || '', text: String(request.input?.text || '').slice(0, 300), choices: request.options.slice(0, 4) };
  };
  const view = (row, log = true, person = '', detail = true) => {
    const { _key, _seen, ...item } = row;
    const info = versionInfo(row);
    const posters = posterIds(row);
    const clean = entry => { const { _upload, _afterApproval, _afterPutAway, ...rest } = entry;
      return { role: 'version', madeAt: entry.at, changed: '', format: null, afterApproval: isAfterApproval(row, entry), ...rest }; };
    const entries = info.byTime.map(entry => ({ ...clean(entry), version: info.versionOfEntry.get(entry.id) ?? null }));
    const versions = info.ordered.map(group => ({ version: group.version, madeAt: group.madeAt,
      changed: [...group.entries].reverse().find(entry => entry.changed)?.changed || '',
      entries: group.entries.map(entry => ({ ...clean(entry), version: group.version })) }));
    const parts = info.byTime.filter(entry => !versionOf(entry) && !posters.has(entry.id)).map(entry => ({ ...clean(entry), version: null }));
    const result = { ...item, entries, versions, parts, group: derivedGroup(row), mark: row.mark ?? null, markAt: row.markAt ?? null, markBy: row.markBy ?? '',
      waitReason: row.waitReason || '', newSinceApproval: countNewSinceApproval(row, posters),
      newSincePutAway: countNewSincePutAway(row, posters),
      putAway: row.putAway ? structuredClone(row.putAway) : null,
      chatAnswer: row.chatAnswer ? structuredClone(row.chatAnswer) : null,
      answer: row.answer ? structuredClone(row.answer) : null,
      ask: askOf(row),
      card: row.card ?? null, replaces: row.replaces ?? null, replacedBy: row.replacedBy ?? null,
      current: row.current ?? null, inApp: inApp(row), seen: countsAsSeen(core, row, person), quietSince: quietSince(row, now()) };
    // The lists carry each entry once; versions and parts answer only on the item itself.
    if (!detail) { delete result.versions; delete result.parts; }
    if (!log) delete result.log;
    return structuredClone(result);
  };
  const core = { told: new WeakMap(), seenRequests: new Set(), state, dir, markDirty, stored, emit, now, settings, limits, folder, partial, disk, find, view, inApp };
  for (const [name, operation] of Object.entries(operations)) core[name] = (...args) => operation(core, ...args);
  const { remove, forget, sweep, item, update, upload, read, mark, putAway, bringBack, answer, answered, settleFromChat, onCardDone, build, moveFile, setSettings } = core;
  const queues = new Map();
  function serial(project, fn) {
    const result = (queues.get(project) || Promise.resolve()).then(async () => {
      sweep(); try { return fn(); } finally { await stored(); }
    });
    const settled = result.catch(() => {}).finally(() => { if (queues.get(project) === settled) queues.delete(project); });
    queues.set(project, settled); return result;
  }
  return { setSettings, item, update, upload, read, remove, forget, sweep, serial, view, settings, lookup: find, mark, putAway, bringBack, answer, answered, settleFromChat, onCardDone, build, moveFile, inApp, library: (project, query) => library(core, project, query),
    done: (canRead, person, query) => done(core, canRead, person, query),
    tidyPreview: canRead => tidyPreview(core, canRead),
    tidyApply: (canRead, input, actor) => tidyApply(core, canRead, input, actor),
    tidyUndo: (canRead, input, actor) => tidyUndo(core, canRead, input, actor),
    seen: (...args) => markSeen(core, ...args),
    finished: (...args) => finished(core, ...args),
    list: (project, person) => state.liveItems.filter(row => row.project === project).sort((a, b) => b.startedAt - a.startedAt).map(row => view(row, false, person, false)),
    all: (...args) => all(core, ...args),
  };
}
