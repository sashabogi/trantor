// #18948 round 3: the janitor's card question is a signed hub request, the way disk-alerts and the
// heartbeat talk — with the machine's own key, never anonymous: an unsigned question gets a 401,
// and a key the hub does not know must never license a deletion. One batched ask covers every
// candidate card before a synchronous scan; the same ask runs again right before removing.
import { z } from 'zod';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { humanCandidates, load } from "./identity.mjs";
import { asString } from "./decode.mjs";
import { sfetch } from "./signed-fetch.mjs";
import { hostId, readConfig, resolveHubInfo } from "./project.mjs";
import { fallbackOwnerSession } from "./balance-publish.mjs";

// Prefer the dedicated disk key; use a machine/session or human key only when
// earlier candidates are absent or refused (401/403), like disk-alerts.
export function diskSignerNames(project, config = readConfig()) {
  const names = ["trantor-disk", `${hostId()}:${project}`, fallbackOwnerSession({ config })];
  for (const name of humanCandidates()) names.push(name);
  return [...new Set(names.filter(Boolean))];
}

// A Map(id → status) for the cards the hub still knows ("removed" for deleted ones, null when a
// row carries no status); null when no key was accepted or the hub stayed silent — the caller
// reads both as "keep everything", never a guess.
export async function cardStatesFromHub(project, ids, {
  hub, request = sfetch, timeoutMs = 5000, signers, config = readConfig(),
} = {}) {
  const url = (hub || resolveHubInfo(project).url).replace(/\/+$/, "");
  const clean = [...new Set(ids.map(Number).filter(id => Number.isInteger(id) && id > 0))].slice(0, 200);
  if (!clean.length) return new Map();
  const target = `${url}/capture/status?project=${encodeURIComponent(project)}&cards=${clean.join(",")}`;
  for (const name of signers || diskSignerNames(project, config)) {
    const identity = load(name);
    if (!identity?.privkey) continue;
    try {
      const response = await request(target, { method: "GET", signal: AbortSignal.timeout(timeoutMs) }, identity);
      if (response.status === 401 || response.status === 403) continue;
      if (!response.ok) return null;
      const body = await response.json();
      const states = new Map();
      for (const row of Array.isArray(body?.cards) ? body.cards : []) {
        if (Number.isInteger(row?.id)) states.set(row.id, asString(row?.status) || null);
      }
      return states;
    } catch { return null; }   // the hub went unreachable mid-ask; another key cannot fix the network
  }
  return null;
}

// Read full cards and every Live version: a failed or truncated inventory licenses nothing.
export const REFERENCE_TIMEOUT_MS = 30000;
export async function referencesFromHub(project, { request = sfetch, hub, signers, loadKey = load,
  timeoutMs = REFERENCE_TIMEOUT_MS, requestTimeoutMs = 10000, home = homedir(),
  now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), paceMs = 1200 } = {}) {
  const root = (hub || resolveHubInfo(project).url).replace(/\/+$/, '');
  const deadline = now() + timeoutMs;
  const dir = join(home, '.agent-bus', 'disk-references');
  const key = text => createHash('sha256').update(text).digest('hex');
  const read = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
  const save = (file, value) => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    fs.renameSync(temp, file);
  };
  const cacheFile = join(dir, key(root + ':' + project) + '.json');
  const cache = read(cacheFile);
  cache.items ||= {};
  for (const name of signers || diskSignerNames(project)) {
    const identity = loadKey(name);
    if (!identity?.privkey) continue;
    // Per key, shared by all projects and subsequent scan/clean processes. Never
    // try another identity to escape a rate limit; an incomplete inventory keeps all output.
    const throttle = join(dir, key(root + ':' + identity.name) + '.rate.json');
    const get = async (path, paced = false) => {
      for (;;) {
        const rate = read(throttle);
        const delay = Math.max(0, (rate.retryAt || 0) - now(), paced ? (rate.nextAt || 0) - now() : 0);
        if (now() + delay >= deadline) throw Error('reference inventory waiting for hub');
        if (paced) save(throttle, { ...rate, nextAt: now() + delay + paceMs });
        if (delay) await wait(delay);
        const remaining = Math.min(requestTimeoutMs, deadline - now());
        if (remaining <= 0) throw Error('reference inventory deadline');
        const response = await request(root + path, { method: 'GET', signal: AbortSignal.timeout(Math.max(1, remaining)) }, identity);
        if (response.status === 429) {
          const retry = response.headers?.get?.('retry-after');
          const seconds = Number(retry);
          const retryAt = retry && Number.isFinite(seconds) ? now() + seconds * 1000 : Date.parse(retry || '') || now() + 60000;
          save(throttle, { ...read(throttle), retryAt: Math.max(now() + paceMs, retryAt) });
          continue;
        }
        if (!response.ok) throw Object.assign(Error(`references refused ${response.status}`), { status: response.status });
        return response.json();
      }
    };
    try {
      const query = `?project=${encodeURIComponent(project)}`;
      let live;
      try {
        live = await get('/live/references' + query);
        if (live.complete !== true || !Array.isArray(live.items)) return null;
      } catch (error) {
        if (error.status !== 404) throw error;
        const listed = await get('/live' + query, true);
        if (!Array.isArray(listed.items) || listed.items.some(row => !row.id)) return null;
        const items = [];
        for (const row of listed.items) {
          const cached = cache.items[row.id];
          if (row.rev != null && cached?.rev === row.rev) { items.push(cached.item); continue; }
          const detail = await get('/live/item' + query + '&id=' + encodeURIComponent(row.id), true);
          if (!z.object({ id: z.string() }).passthrough().safeParse(detail.item).success || detail.item.id !== row.id) return null;
          items.push(detail.item);
          if (row.rev != null) {
            cache.items[row.id] = { rev: detail.item.rev ?? row.rev, item: detail.item };
            save(cacheFile, cache); // An interrupted old-hub inventory resumes at the next revision miss.
          }
        }
        cache.items = Object.fromEntries(listed.items.filter(row => cache.items[row.id]).map(row => [row.id, cache.items[row.id]]));
        save(cacheFile, cache);
        live = { items };
      }
      const cards = await get('/tasks' + query);
      if (!Array.isArray(cards.tasks)) return null;
      return JSON.stringify(cards.tasks) + '\n' + JSON.stringify(live.items);
    } catch (error) {
      if (error.status === 401 || error.status === 403) continue;
      return null;
    }
  }
  return null;
}

export async function sendCleanupPlan(project, text, operation, { request = sfetch, loadKey = load, signers, hub } = {}) {
  const root = (hub || resolveHubInfo(project).url).replace(/\/+$/, '');
  for (const name of signers || diskSignerNames(project)) {
    const identity = loadKey(name);
    if (!identity?.privkey) continue;
    try {
      const response = await request(root + '/send', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: identity.name, to: 'all', project, kind: 'alert', wake: false, text, _op: operation }),
        signal: AbortSignal.timeout(5000) }, identity);
      if (response.ok) return true;
    } catch {}
  }
  return false;
}
