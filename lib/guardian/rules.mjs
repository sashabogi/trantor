import { DEFAULT_KEEP, isProtectedProgram, protectedProcesses } from './protection.mjs';
import { PressureWindow } from './pressure.mjs';

export const DEFAULTS = Object.freeze({ dryRun: true, sampleMs: 5000, orphanMs: 600000, orphanBytes: 1024 ** 3, keep: DEFAULT_KEEP, treeBytes: 8 * 1024 ** 3,
  swapGrowthBytes: 2 * 1024 ** 3, swapWindowMs: 60000, pressureMs: 30000, pressureMinBytes: 1024 ** 3, stopIntervalMs: 30000, psiSomeAvg10: 10, graceMs: 10000 });

const DAY_MS = 24 * 60 * 60 * 1000;

export function guardianConfig(value = {}) {
  const config = { ...DEFAULTS, ...value, dryRun: value.dryRun !== false };
  for (const key of ['sampleMs', 'orphanMs', 'orphanBytes', 'treeBytes', 'swapGrowthBytes', 'swapWindowMs', 'pressureMs', 'pressureMinBytes', 'stopIntervalMs', 'psiSomeAvg10', 'graceMs']) {
    if (!Number.isFinite(config[key]) || config[key] <= 0) throw new Error(`resourceGuardian.${key} must be positive`);
  }
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: config.json is external input; this decoder rejects non-string keep entries before basename matching.
  if (!Array.isArray(config.keep) || config.keep.some(name => typeof name !== 'string' || !name || /[/\\]/.test(name))) {
    throw new Error('resourceGuardian.keep must contain executable basenames');
  }
  config.keep = [...new Set([...DEFAULT_KEEP, ...config.keep.map(name => name.toLowerCase())])];
  if (config.pressureMs < 30000 || config.stopIntervalMs < 30000) throw new Error('guardian pressure and stop intervals must be at least 30000ms');
  return config;
}

export const processKey = row => `${row.pid}:${row.start}`;
const sessionPattern = /^[\w.-]+:[\w.-]+$/;

export function environmentOwner(env = {}) {
  const session = env.TRANTOR_AGENT_IDENTITY || env.RELAY_SESSION;
  if (sessionPattern.test(session || '')) return { label: session, session };
  if (env.CLAUDE_CODE_SESSION_ID) return { label: `Claude session ${env.CLAUDE_CODE_SESSION_ID}`, session: null };
  if (env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_CODE_SSE_PORT || env.CLAUDE_CODE_MESSAGING) {
    return { label: 'Claude session (bus identity unavailable)', session: null };
  }
  const marks = runMarks(env);
  if (marks.length) return { label: `Trantor run ${marks.at(-1)}`, session: null };
  return null;
}

/** The turns, gates and test runs a process was started by (lib/process-tree.mjs). */
export const runMarks = (env = {}) => (env.TRANTOR_RUN_MARKS || '').split(',').filter(Boolean);

// A run is going while one of its processes still hangs from a parent outside it. Its creator has no
// mark of it; a process whose parent ended hangs from pid 1.
export function liveRuns(rows, marksOf) {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const live = new Set();
  for (const row of rows) {
    const parent = byPid.get(row.ppid);
    if (!parent || parent.pid <= 1) continue;
    const above = marksOf(parent);
    for (const mark of marksOf(row)) if (!above.includes(mark)) live.add(mark);
  }
  return live;
}

// Ownership is evidence, never a command-name match. Start identity survives reparenting, not PID reuse.
export function attributeProcesses(rows, ledger, excluded = new Set()) {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const live = new Set(rows.map(processKey));
  for (const key of ledger.keys()) if (!live.has(key)) ledger.delete(key);
  const visiting = new Set();
  const owners = new Map();
  function ownerOf(row) {
    if (!row || row.pid <= 1 || !row.start || visiting.has(row.pid)) return null;
    if (owners.has(row.pid)) return owners.get(row.pid);
    visiting.add(row.pid);
    const parent = byPid.get(row.ppid);
    const inherited = ownerOf(parent);
    let owner = ledger.get(processKey(row));
    if (!owner) {
      owner = inherited || environmentOwner(row.env);
      const marks = runMarks(row.env);
      if (owner && marks.length) owner = { ...owner, marks };
    }
    visiting.delete(row.pid);
    owners.set(row.pid, owner);
    if (owner) ledger.set(processKey(row), owner);
    return owner;
  }
  for (const row of rows) ownerOf(row);
  return rows.filter(row => owners.get(row.pid) && !excluded.has(row.pid)).map(row => ({ ...row, owner: owners.get(row.pid) }));
}

export function ownedTrees(rows) {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const groups = new Map();
  for (const row of rows) {
    let root = row;
    const seen = new Set([row.pid]);
    while (byPid.has(root.ppid) && !seen.has(root.ppid)) {
      const parent = byPid.get(root.ppid);
      if (parent.owner.label !== row.owner.label) break;
      root = parent;
      seen.add(root.pid);
    }
    const key = processKey(root);
    if (!groups.has(key)) groups.set(key, { key, root, owner: root.owner, rows: [], bytes: 0 });
    const tree = groups.get(key);
    tree.rows.push(row);
    tree.bytes += Math.max(0, row.rss || 0);
  }
  return [...groups.values()].sort((a, b) => b.bytes - a.bytes);
}

function limitsBroken(tree, config, now, live) {
  const reasons = [];
  if (tree.bytes > config.treeBytes) reasons.push('tree memory cap');
  if (tree.root.ppid > 1 || now - tree.root.startedAt < config.orphanMs) return reasons;
  if (tree.bytes > config.orphanBytes) reasons.push('orphan age and memory');
  if (tree.root.owner.marks?.some(mark => !live.has(mark))) reasons.push('orphan of an ended run');
  return reasons;
}

// Orphans of runs that are over, whatever their age or size: what is left behind right now.
function leftoversOf(trees, live) {
  const left = trees.filter(tree => tree.root.ppid <= 1 && tree.root.owner.marks?.some(mark => !live.has(mark)));
  return { count: left.reduce((sum, tree) => sum + tree.rows.length, 0), bytes: left.reduce((sum, tree) => sum + tree.bytes, 0) };
}

function candidates(trees, sustained, config, now, busy, lastStopAt, live) {
  const selected = [];
  for (const tree of trees) {
    const reasons = limitsBroken(tree, config, now, live);
    if (reasons.length) selected.push({ ...tree, reasons });
  }
  selected.sort((a, b) => Number(b.root.ppid <= 1) - Number(a.root.ppid <= 1) || b.bytes - a.bytes);
  if (selected.length) return selected;
  if (!sustained || busy || (lastStopAt != null && now - lastStopAt < config.stopIntervalMs)) return [];
  const ordered = trees.filter(tree => tree.bytes >= config.pressureMinBytes).sort((a, b) => Number(b.root.ppid <= 1) - Number(a.root.ppid <= 1) || b.bytes - a.bytes);
  return ordered.slice(0, 1).map(tree => ({ ...tree, reasons: ['sustained machine memory pressure'], pressureOnly: true }));
}

export class Guardian {
  constructor({ config = {}, now = Date.now, signal, inspect, checkpoint = () => {}, excluded = [], saved = {} }) {
    this.config = guardianConfig(config);
    this.now = now;
    this.signal = signal;
    this.inspect = inspect;
    this.checkpoint = checkpoint;
    this.excluded = new Set(excluded);
    this.ledger = new Map(saved.owners || []);
    this.episodes = new Map(saved.episodes || []);
    this.pending = new Map(saved.pending || []);
    this.protected = new Set(saved.protected || []);
    this.reportedProtected = new Set(saved.reportedProtected || []);
    this.pressure = new PressureWindow();
    this.pressureEpisode = saved.pressureEpisode || null;
    this.lastStopAt = saved.lastStopAt ?? null;
    this.stops = saved.stops || [];
    for (const [owner, episode] of this.episodes) {
      if (episode.dryRun !== this.config.dryRun) this.episodes.delete(owner);
    }
    if (this.config.dryRun) this.pending.clear();
  }

  saved() {
    return { owners: [...this.ledger], episodes: [...this.episodes], pending: [...this.pending],
      pressureEpisode: this.pressureEpisode, protected: [...this.protected], reportedProtected: [...this.reportedProtected], lastStopAt: this.lastStopAt, stops: this.stops };
  }

  // Recheck each positive PID immediately before each signal; never signal a process group.
  async send(row, kind, pressureOnly = false) {
    if (this.config.dryRun || this.excluded.has(row.pid) || this.protected.has(processKey(row)) || row.pid <= 1) return false;
    const current = await this.inspect(row.pid);
    if (!current || isProtectedProgram(current, this.config.keep) || processKey(current) !== processKey(row) || !this.ledger.has(processKey(row))) return false;
    if (kind === 'SIGTERM') {
      if (pressureOnly) this.lastStopAt = this.now();
      await this.checkpoint();
    }
    try { await this.signal(row.pid, kind); }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
    if (kind === 'SIGTERM') this.stops.push(this.now());
    return true;
  }

  episode(tree) {
    const key = tree.owner.label;
    if (!this.episodes.has(key)) {
      this.episodes.set(key, { owner: tree.owner, id: `${this.now()}:${tree.key}`, reasons: [], targets: [], announced: false, thresholds: this.config, dryRun: this.config.dryRun });
    }
    const episode = this.episodes.get(key);
    for (const reason of tree.reasons) if (!episode.reasons.includes(reason)) episode.reasons.push(reason);
    for (const row of tree.rows) {
      if (!episode.targets.some(target => processKey(target) === processKey(row))) {
        episode.targets.push({ pid: row.pid, start: row.start, command: row.command, rss: row.rss });
      }
    }
    return episode;
  }

  async advance(rows) {
    const live = new Map(rows.map(row => [processKey(row), row]));
    for (const [key, pending] of this.pending) {
      if (!live.has(key)) { this.pending.delete(key); continue; }
      if (this.now() - pending.termAt < this.config.graceMs || pending.killed) continue;
      if (await this.send(pending.row, 'SIGKILL')) pending.killed = true;
      else this.pending.delete(key);
    }
  }

  async stop(tree) {
    if (this.config.dryRun) {
      this.episode(tree);
      if (tree.pressureOnly) this.lastStopAt = this.now();
      await this.checkpoint();
      return;
    }
    // Every member keeps its own PID/start check even when an earlier TERM reparents it.
    for (const row of [...tree.rows].reverse()) {
      const key = processKey(row);
      if (this.pending.has(key)) continue;
      if (await this.send(row, 'SIGTERM', tree.pressureOnly)) {
        this.pending.set(key, { row, termAt: this.now(), killed: false });
        this.episode({ ...tree, rows: [row] });
      }
    }
  }

  notifications(rows, active, pressure) {
    const live = new Map(rows.map(row => [processKey(row), row]));
    const events = [];
    for (const [owner, episode] of this.episodes) {
      const waiting = !this.config.dryRun && episode.targets.some(row => this.pending.has(processKey(row)) || live.has(processKey(row)));
      if (!episode.announced && (this.config.dryRun || !waiting)) {
        const bytes = episode.targets.reduce((sum, row) => sum + (row.rss || 0), 0);
        const remaining = episode.targets.reduce((sum, row) => sum + (live.get(processKey(row))?.rss || 0), 0);
        events.push({ ...episode, bytes, freedBytes: this.config.dryRun ? 0 : Math.max(0, bytes - remaining) });
        episode.announced = true;
      }
      if (!waiting && !active.has(owner) && !pressure) this.episodes.delete(owner);
    }
    return events;
  }

  protectionReports(rows, protectedPids) {
    const over = rows.filter(row => protectedPids.has(row.pid) && row.rss > this.config.treeBytes);
    const active = new Set(over.map(processKey));
    for (const key of this.reportedProtected) if (!active.has(key)) this.reportedProtected.delete(key);
    return over.filter(row => !this.reportedProtected.has(processKey(row))).map(row => {
      const key = processKey(row);
      this.reportedProtected.add(key);
      const owner = this.ledger.get(key) || { label: 'bus identity unavailable', session: null };
      return { id: `protected:${this.now()}:${key}`, owner, targets: [{ pid: row.pid, start: row.start, command: row.command, rss: row.rss }],
        reasons: ['protected process over memory cap'], action: 'report', thresholds: this.config, dryRun: this.config.dryRun, bytes: row.rss, freedBytes: 0 };
    });
  }

  pressureReports(rows, protectedPids, pressure, trees, selected) {
    if (!pressure.active) this.pressureEpisode = null;
    if (!pressure.sustained || this.pressureEpisode || selected.length || this.pending.size || trees.some(tree => tree.bytes >= this.config.pressureMinBytes)) return [];
    this.pressureEpisode = { id: `pressure:${this.now()}`, owner: { label: 'machine', session: null },
      action: 'pressure-report', dryRun: this.config.dryRun, thresholds: this.config,
      reasons: ['sustained machine memory pressure'], bytes: 0, freedBytes: 0,
      targets: [...rows].sort((a, b) => b.rss - a.rss).slice(0, 5).map(row => ({
        pid: row.pid, start: row.start, command: row.command, rss: row.rss, protected: protectedPids.has(row.pid),
      })) };
    return [this.pressureEpisode];
  }

  cancelProtectedStops(protectedPids) {
    for (const [key, pending] of this.pending) if (protectedPids.has(pending.row.pid)) this.pending.delete(key);
    for (const [owner, episode] of this.episodes) {
      episode.targets = episode.targets.filter(row => !protectedPids.has(row.pid));
      if (!episode.targets.length) this.episodes.delete(owner);
    }
  }

  async sample(rows, health = {}) {
    const protectedPids = protectedProcesses(rows, this.protected, this.config.keep);
    const owned = attributeProcesses(rows, this.ledger, new Set([...this.excluded, ...protectedPids]));
    this.cancelProtectedStops(protectedPids);
    await this.advance(rows);
    const pressure = this.pressure.sample(health, this.now(), this.config);
    const trees = ownedTrees(owned);
    const live = liveRuns(rows, row => this.ledger.get(processKey(row))?.marks || runMarks(row.env));
    const selected = candidates(trees, pressure.sustained, this.config, this.now(), this.pending.size > 0, this.lastStopAt, live);
    for (const tree of selected) await this.stop(tree);
    const active = new Set(trees.filter(tree => limitsBroken(tree, this.config, this.now(), live).length).map(tree => tree.owner.label));
    const events = [...this.pressureReports(rows, protectedPids, pressure, trees, selected), ...this.protectionReports(rows, protectedPids), ...this.notifications(rows, active, pressure.active)];
    this.stops = this.stops.filter(at => this.now() - at < DAY_MS);
    return { events, selected, owned: owned.length, pending: this.pending.size, pressure,
      stopped24h: this.stops.length, leftovers: leftoversOf(trees, live) };
  }

}

function readableThreshold(value, kind) {
  const units = kind === 'bytes'
    ? [[1024 ** 3, 'GiB'], [1024 ** 2, 'MiB'], [1024, 'KiB'], [1, 'bytes']]
    : [[60000, 'min'], [1000, 's'], [1, 'ms']];
  const [scale, label] = units.find(([scale]) => value >= scale) || units.at(-1);
  return `${Number((value / scale).toFixed(2))} ${label}`;
}

function ruleText(reasons, config) {
  return reasons.map(reason => {
    if (reason === 'tree memory cap' || reason === 'protected process over memory cap') return `${reason} (RSS > ${readableThreshold(config.treeBytes, 'bytes')})`;
    if (reason === 'orphan age and memory') return `${reason} (age >= ${readableThreshold(config.orphanMs, 'ms')}, RSS > ${readableThreshold(config.orphanBytes, 'bytes')})`;
    if (reason === 'orphan of an ended run') return `${reason} (age >= ${readableThreshold(config.orphanMs, 'ms')}, any size)`;
    if (reason === 'sustained machine memory pressure') return `${reason} (>= ${readableThreshold(config.pressureMs, 'ms')}; tree RSS >= ${readableThreshold(config.pressureMinBytes, 'bytes')}; kernel warn/critical, PSI > ${config.psiSomeAvg10}%, available < 5%, or swap growth > ${readableThreshold(config.swapGrowthBytes, 'bytes')}/${readableThreshold(config.swapWindowMs, 'ms')})`;
    return reason;
  }).join(', ');
}

const gib = bytes => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

/** The program a reader recognises: the largest target's executable name. */
export function episodeApp(event) {
  const largest = [...(event.targets || [])].sort((a, b) => (b.rss || 0) - (a.rss || 0))[0];
  return largest?.command || 'unknown program';
}

// #15751: an enforcing message leads with the app, the memory and the one thing the reader can do;
// PIDs come last. Dry-run text goes only to the guardian's review log, never to a person.
export function episodeText(event) {
  const targets = event.targets.map(row => `${row.pid} ${row.command}`).join(', ');
  const rules = ruleText(event.reasons, event.thresholds || DEFAULTS);
  const app = episodeApp(event);
  if (event.dryRun) {
    const prefix = 'DRY RUN: nothing was stopped. No action needed; the guardian is observing. ';
    if (event.action === 'pressure-report') {
      const consumers = event.targets.map(row => `${row.pid} ${row.command} ${gib(row.rss)}${row.protected ? ' (protected)' : ''}`).join(', ');
      return `${prefix}resource guardian: nothing was stopped; no eligible tree meets the pressure minimum; ${rules}; top consumers: ${consumers}`;
    }
    if (event.action === 'report') return `${prefix}resource guardian: protected ${targets}; owner ${event.owner.label}; ${rules}; ${gib(event.bytes)} RSS; never signalled`;
    return `${prefix}resource guardian: observed ${targets}; owner ${event.owner.label}; ${rules}; ${gib(event.bytes)} RSS targeted.`;
  }
  if (event.action === 'pressure-report') {
    const consumers = event.targets.map(row => `${row.pid} ${row.command} ${gib(row.rss)}${row.protected ? ' (protected)' : ''}`).join(', ');
    return `Machine memory pressure, largest ${app}: nothing was stopped; no eligible tree meets the pressure minimum. To relieve it, quit ${app} or another top consumer. Rule: ${rules}. Top consumers: ${consumers}`;
  }
  if (event.action === 'report') {
    return `${app} is using ${gib(event.bytes)} RSS, over the memory cap; it is protected and was never signalled. To free the memory, quit ${app} yourself. Owner ${event.owner.label}; rule: ${rules}. Processes: ${targets}`;
  }
  return `${app} stopped by the resource guardian: ${gib(event.freedBytes)} RSS released (estimate). To keep ${app} running in future, add "${app}" to resourceGuardian.keep in config.json and restart the guardian. Owner ${event.owner.label}; rule: ${rules}. Processes stopped: ${targets}`;
}
