import { DEFAULT_KEEP, isProtectedProgram, protectedProcesses } from './protection.mjs';
import { PressureWindow } from './pressure.mjs';

export const DEFAULTS = Object.freeze({ dryRun: true, sampleMs: 5000, orphanMs: 600000, orphanBytes: 1024 ** 3, keep: DEFAULT_KEEP, treeBytes: 8 * 1024 ** 3,
  swapGrowthBytes: 2 * 1024 ** 3, swapWindowMs: 60000, pressureMs: 30000, stopIntervalMs: 30000, psiSomeAvg10: 10, graceMs: 10000 });

export function guardianConfig(value = {}) {
  const config = { ...DEFAULTS, ...value, dryRun: value.dryRun !== false };
  for (const key of ['sampleMs', 'orphanMs', 'orphanBytes', 'treeBytes', 'swapGrowthBytes', 'swapWindowMs', 'pressureMs', 'stopIntervalMs', 'psiSomeAvg10', 'graceMs']) {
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
  return null;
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
    const owner = ledger.get(processKey(row)) || inherited || environmentOwner(row.env);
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

function candidates(trees, sustained, config, now, busy, lastStopAt) {
  const selected = [];
  for (const tree of trees) {
    const reasons = [];
    if (tree.bytes > config.treeBytes) reasons.push('tree memory cap');
    if (tree.root.ppid <= 1 && now - tree.root.startedAt >= config.orphanMs && tree.bytes > config.orphanBytes) reasons.push('orphan age and memory');
    if (reasons.length) selected.push({ ...tree, reasons });
  }
  selected.sort((a, b) => Number(b.root.ppid <= 1) - Number(a.root.ppid <= 1) || b.bytes - a.bytes);
  if (selected.length) return selected;
  if (!sustained || busy || (lastStopAt != null && now - lastStopAt < config.stopIntervalMs)) return [];
  const ordered = [...trees].sort((a, b) => Number(b.root.ppid <= 1) - Number(a.root.ppid <= 1) || b.bytes - a.bytes);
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
    this.lastStopAt = saved.lastStopAt ?? null;
    for (const [owner, episode] of this.episodes) {
      if (episode.dryRun !== this.config.dryRun) this.episodes.delete(owner);
    }
    if (this.config.dryRun) this.pending.clear();
  }

  saved() {
    return { owners: [...this.ledger], episodes: [...this.episodes], pending: [...this.pending],
      protected: [...this.protected], reportedProtected: [...this.reportedProtected], lastStopAt: this.lastStopAt };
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
    return true;
  }

  episode(tree) {
    const key = tree.owner.label;
    if (!this.episodes.has(key)) {
      this.episodes.set(key, { owner: tree.owner, id: `${this.now()}:${tree.key}`, reasons: [], targets: [], announced: false, dryRun: this.config.dryRun });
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
        reasons: ['protected process over memory cap'], action: 'report', dryRun: this.config.dryRun, bytes: row.rss, freedBytes: 0 };
    });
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
    const selected = candidates(trees, pressure.sustained, this.config, this.now(), this.pending.size > 0, this.lastStopAt);
    for (const tree of selected) await this.stop(tree);
    const active = new Set(trees.filter(tree => tree.bytes > this.config.treeBytes ||
      (tree.root.ppid <= 1 && this.now() - tree.root.startedAt >= this.config.orphanMs && tree.bytes > this.config.orphanBytes)).map(tree => tree.owner.label));
    const events = [...this.protectionReports(rows, protectedPids), ...this.notifications(rows, active, pressure.active)];
    return { events, selected, owned: owned.length, pending: this.pending.size, pressure };
  }

}

export function episodeText(event) {
  const targets = event.targets.map(row => `${row.pid} ${row.command}`).join(', ');
  if (event.action === 'report') return `resource guardian: protected ${targets}; owner ${event.owner.label}; over memory cap at ${(event.bytes / 1024 ** 3).toFixed(2)} GiB RSS; never signalled`;
  const memory = event.dryRun ? `${(event.bytes / 1024 ** 3).toFixed(2)} GiB RSS targeted` : `${(event.freedBytes / 1024 ** 3).toFixed(2)} GiB RSS released (estimate)`;
  return `resource guardian: ${event.dryRun ? 'would stop' : 'stopped'} ${targets}; owner ${event.owner.label}; ${event.reasons.join(', ')}; ${memory}`;
}
