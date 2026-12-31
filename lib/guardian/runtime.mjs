import { diskKeeper } from "./disk.mjs";
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { hostname } from 'node:os';
import { Guardian, episodeApp, episodeText, guardianConfig } from './rules.mjs';
import { guardianExclusions, guardianHealth, processSnapshot } from './processes.mjs';
import { inspectGuardianProcess } from './protection.mjs';
import { load } from '../identity.mjs';
import { sfetchJson } from '../signed-fetch.mjs';

export function readGuardianFile(file, fallback) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

export function writeGuardianFile(file, value) {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

export const REVIEW_LOG = 'resource-guardian-observations.jsonl';
const REVIEW_LOG_BYTES = 4 * 1024 ** 2;

// #15751: a dry-run episode needs no action, so it is never a bus message or a wake. It lands in
// the guardian's own review log, which the dry-run review and `guardian status`/doctor read.
export function recordObservation(bus, event, ts) {
  const file = join(bus, REVIEW_LOG);
  try { if (statSync(file).size > REVIEW_LOG_BYTES) renameSync(file, `${file}.1`); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const entry = { ts, id: event.id, action: event.action || 'observe', app: episodeApp(event), owner: event.owner.label,
    reasons: event.reasons, bytes: event.bytes || 0, targets: event.targets.map(row => ({ pid: row.pid, command: row.command, rss: row.rss })),
    text: episodeText(event) };
  appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
}

export function readObservations(bus) {
  let raw;
  try { raw = readFileSync(join(bus, REVIEW_LOG), 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return raw.split('\n').filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
}

export function episodeDeliveries(event, config, { hub, duty }) {
  const project = event.owner.session?.split(':')[1] || 'trantor-duty';
  const to = [...new Set([event.owner.session, config.resourceGuardian?.operator || config.ownerIdentity].filter(Boolean))];
  const operator = config.resourceGuardian?.operator || config.ownerIdentity;
  if (!operator) throw new Error('resource guardian: configure ownerIdentity or resourceGuardian.operator for episode delivery');
  return to.map(recipient => ({ hub: config.hubs?.[project] || hub || config.url, duty,
    payload: { from: duty, to: recipient, project, text: episodeText(event), kind: 'alert',
      _op: `guardian:${createHash('sha256').update(`${hostname()}:${event.id}:${recipient}`).digest('hex')}`, wake: recipient === event.owner.session } }));
}

export async function deliverEpisode(delivery, { identity = load(delivery.duty), request = sfetchJson } = {}) {
  if (!identity) throw new Error(`resource guardian: no enrolled duty identity ${delivery.duty}`);
  if (!delivery.hub) throw new Error('resource guardian: no hub configured');
  const response = await request(`${delivery.hub}/send`, { identity, payload: delivery.payload, signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`resource guardian message to ${delivery.payload.to} refused: HTTP ${response.status}`);
}

export function createGuardianRuntime({ bus, hub, duty = 'claude:trantor-duty', now = Date.now, pid = process.pid,
  snapshot = processSnapshot, health = guardianHealth, disk = diskKeeper(), signal = (pid, kind) => process.kill(pid, kind), deliver = deliverEpisode, log = console.log }) {
  mkdirSync(bus, { recursive: true });
  const configPath = join(bus, 'config.json');
  let config = readGuardianFile(configPath, {});
  const statePath = join(bus, 'resource-guardian-state.json');
  const saved = readGuardianFile(statePath, {});
  const create = engine => new Guardian({ config: config.resourceGuardian, now, saved: engine,
    signal, inspect: pid => inspectGuardianProcess(pid, snapshot, guardian.config.keep), checkpoint: () => save() });
  let guardian = create(saved.engine);
  function reload() {
    const next = readGuardianFile(configPath, {});
    const changed = JSON.stringify(config.resourceGuardian) !== JSON.stringify(next.resourceGuardian);
    if (changed) guardianConfig(next.resourceGuardian);
    config = next;
    if (changed) guardian = create(guardian.saved());
  }
  const outbox = saved.outbox || [];
  let flushing = false, sampling = false, deliveryError = '', sampleError = '';
  const save = () => writeGuardianFile(statePath, { engine: guardian.saved(), outbox });
  const status = value => writeGuardianFile(join(bus, 'resource-guardian-status.json'), {
    ts: now(), pid, dryRun: guardian.config.dryRun, deliveryError, ...value,
  });
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      while (outbox.length) {
        const item = outbox[0];
        // An observation queued before #15751 is not delivered; it is already in the review log.
        if (item.event.dryRun) { outbox.shift(); save(); continue; }
        item.deliveries ||= episodeDeliveries(item.event, config, { hub, duty });
        while (item.deliveries.length) { await deliver(item.deliveries[0]); item.deliveries.shift(); save(); }
        outbox.shift(); save();
      }
      deliveryError = '';
    } catch (error) {
      if (!deliveryError) log(error.message);
      deliveryError = error.message;
    } finally { flushing = false; }
  }
  async function tick() {
    if (sampling) return;
    sampling = true;
    try {
      reload();
      void disk({ dryRun: guardian.config.dryRun }).catch(error => log(`disk keeper: ${error.message}`));
      const rows = await snapshot({ known: [...guardian.ledger.keys()] });
      guardian.excluded = guardianExclusions(rows, pid);
      const result = await guardian.sample(rows, await health());
      for (const event of result.events) {
        log(episodeText(event));
        if (event.dryRun) recordObservation(bus, event, now());
        else outbox.push({ event });
      }
      save();
      status({ owned: result.owned, pending: result.pending, stopped24h: result.stopped24h,
        leftovers: result.leftovers.count, leftoverBytes: result.leftovers.bytes, named: result.leftovers.named });
      sampleError = '';
      return result;
    } catch (error) {
      status({ error: error.message });
      if (!sampleError) log(`resource guardian sampling failed: ${error.message}`);
      sampleError = error.message;
      throw error;
    } finally { sampling = false; }
  }
  return { tick, flush, get guardian() { return guardian; }, get config() { return guardian.config; } };
}
