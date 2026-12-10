export const DEFAULTS = Object.freeze({ dryRun: true, sampleMs: 5000, orphanMs: 600000, treeBytes: 8 * 1024 ** 3, swapBytes: 8 * 1024 ** 3, graceMs: 10000 });

export function guardianConfig(value = {}) {
  const config = { ...DEFAULTS, ...value, dryRun: value.dryRun !== false };
  for (const key of ['sampleMs', 'orphanMs', 'treeBytes', 'swapBytes', 'graceMs']) {
    if (!Number.isFinite(config[key]) || config[key] <= 0) throw new Error(`resourceGuardian.${key} must be positive`);
  }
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

export function underPressure(health, config) {
  return health.swapUsed > config.swapBytes || ['warn', 'critical'].includes(health.pressure);
}

function candidates(trees, health, config, now, busy) {
  const selected = [];
  for (const tree of trees) {
    const reasons = [];
    if (tree.bytes > config.treeBytes) reasons.push('tree memory cap');
    if (tree.root.ppid <= 1 && now - tree.root.startedAt >= config.orphanMs) reasons.push('orphan age');
    if (reasons.length) selected.push({ ...tree, reasons });
  }
  if (underPressure(health, config)) {
    if (busy || !trees.length) return [];
    const largest = selected.find(tree => tree.key === trees[0].key) || { ...trees[0], reasons: [] };
    return [{ ...largest, reasons: [...largest.reasons, 'machine memory pressure'] }];
  }
  return selected;
}

export class Guardian {
  constructor({ config = {}, now = Date.now, signal, inspect, excluded = [], saved = {} }) {
    this.config = guardianConfig(config);
    this.now = now;
    this.signal = signal;
    this.inspect = inspect;
    this.excluded = new Set(excluded);
    this.ledger = new Map(saved.owners || []);
    this.episodes = new Map(saved.episodes || []);
    this.pending = new Map(saved.pending || []);
    for (const [owner, episode] of this.episodes) {
      if (episode.dryRun !== this.config.dryRun) this.episodes.delete(owner);
    }
    if (this.config.dryRun) this.pending.clear();
  }

  saved() {
    return { owners: [...this.ledger], episodes: [...this.episodes], pending: [...this.pending] };
  }

  // Recheck each positive PID immediately before each signal; never signal a process group.
  async send(row, kind) {
    if (this.config.dryRun || this.excluded.has(row.pid) || row.pid <= 1) return false;
    const current = await this.inspect(row.pid);
    if (!current || processKey(current) !== processKey(row) || !this.ledger.has(processKey(row))) return false;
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
    if (this.config.dryRun) { this.episode(tree); return; }
    // Children go first so a cooperative parent cannot leave a worker outside this batch.
    for (const row of [...tree.rows].reverse()) {
      const key = processKey(row);
      if (this.pending.has(key)) continue;
      if (await this.send(row, 'SIGTERM')) {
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

  async sample(rows, health = {}) {
    const owned = attributeProcesses(rows, this.ledger, this.excluded);
    await this.advance(rows);
    const trees = ownedTrees(owned);
    const selected = candidates(trees, health, this.config, this.now(), this.pending.size > 0);
    for (const tree of selected) await this.stop(tree);
    const active = new Set(selected.map(tree => tree.owner.label));
    const events = this.notifications(rows, active, underPressure(health, this.config));
    return { events, selected, owned: owned.length, pending: this.pending.size };
  }
}

export function episodeText(event) {
  const targets = event.targets.map(row => `${row.pid} ${row.command}`).join(', ');
  const memory = event.dryRun ? `${(event.bytes / 1024 ** 3).toFixed(2)} GiB RSS targeted` : `${(event.freedBytes / 1024 ** 3).toFixed(2)} GiB RSS released (estimate)`;
  return `resource guardian: ${event.dryRun ? 'would stop' : 'stopped'} ${targets}; owner ${event.owner.label}; ${event.reasons.join(', ')}; ${memory}`;
}
