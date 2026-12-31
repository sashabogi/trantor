import { pathSet, hasAncestor } from './disk-paths.mjs';
import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { join, basename } from 'node:path';
import { atomicJson } from './disk-first-clean.mjs';

export class DiskScanYield extends Error {}
export class DiskProgress {
  constructor({ fs, home, now = Date.now, sliceMs = 90000, file = 'disk-scan.json' }) {
    this.fs = fs; this.home = home; this.clock = now; this.deadline = now() + sliceMs;
    this.path = join(home, '.agent-bus', file);
    fs.mkdirSync(join(home, '.agent-bus'), { recursive: true });
    try { this.state = JSON.parse(fs.readFileSync(this.path, 'utf8')); } catch {}
    if (!this.state || ![2, 3].includes(this.state.version) || now() - this.state.started > 86400000) {
      this.state = { version: 3, outputLayout: 1, started: now(), sizes: {}, stages: {}, active: null, complete: false };
    }
    this.parts = join(this.path + '.parts', String(this.state.started));
    fs.mkdirSync(this.parts, { recursive: true });
    this.values = new Map();
    if (this.state.version === 2) {
      for (const [name, value] of Object.entries(this.state.stages)) this.state.stages[name] = this.store('stage:' + name, value);
      this.state.version = 3;
    }
    if (this.state.resumeFile) {
      Object.assign(this.state, this.restore({ file: this.state.resumeFile }));
      delete this.state.resumeFile;
    }
    this.state.steps ||= {};
    // Refresh output inventories after grouping changes; measured sizes and other
    // completed stages still belong to this scan and need not start over.
    if (this.state.outputLayout !== 1) {
      for (const name of ['seats', 'nested', 'junk', 'external', 'validation']) delete this.state.stages[name];
      for (const name of Object.keys(this.state.steps)) if (/^(?:junk:|validate:)/.test(name)) delete this.state.steps[name];
      delete this.state.report;
      this.state.outputLayout = 1;
      this.state.complete = false;
    }
    this.expected = [];
    const children = path => { try { return fs.readdirSync(path, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => join(path, e.name)); } catch { return []; } };
    for (const root of ['worktrees', 'cache']) for (const project of children(join(home, '.agent-bus', root))) this.expected.push(...children(project));
    this.expected.push(...children(join(home, '.agent-bus', 'runs')));
    this.state.pending ||= {};
    this.lastSaved = this.clock();
  }
  reset() {
    const previousParts = this.parts;
    this.state = { version: 3, outputLayout: 1, started: this.clock(), sizes: {}, stages: {}, steps: {}, pending: {}, active: null, complete: false };
    this.parts = join(this.path + '.parts', String(this.state.started));
    this.fs.mkdirSync(this.parts, { recursive: true });
    this.values.clear();
    if (previousParts !== this.parts) this.fs.rmSync(previousParts, { recursive: true, force: true });
  }
  store(name, value) {
    const file = createHash('sha256').update(name).digest('hex') + '.json.gz';
    const path = join(this.parts, file), temp = `${path}.${process.pid}.tmp`;
    this.fs.writeFileSync(temp, gzipSync(JSON.stringify(value)), { mode: 0o600 });
    this.fs.renameSync(temp, path);
    return { file };
  }
  restore(ref) { return JSON.parse(gunzipSync(this.fs.readFileSync(join(this.parts, ref.file))).toString()); }
  save(force = true) {
    if (!force && this.clock() - this.lastSaved < 5000) return;
    let snapshot = this.state;
    // Large result inventories are immutable parts, written once when completed.
    // Spill an unusually wide traversal too; the manifest stays small at any fanout.
    if (Buffer.byteLength(JSON.stringify(snapshot)) > 1500000) {
      const { sizes, active, pending, steps, ...rest } = snapshot;
      const ref = this.store('resume', { sizes, active, pending, steps });
      snapshot = { ...rest, resumeFile: ref.file };
    }
    atomicJson(this.fs, this.path, snapshot);
    if (!this.state.complete) atomicJson(this.fs, join(this.home, '.agent-bus', 'disk-report.json'), this.partial());
    this.lastSaved = this.clock();
  }
  pause() {
    if (this.clock() >= this.deadline) { this.save(); throw new DiskScanYield('disk measurement checkpoint saved'); }
  }
  cached(group, name, fn) {
    const key = group + ':' + name;
    if (Object.hasOwn(this.state[group], name)) {
      if (!this.values.has(key)) this.values.set(key, this.restore(this.state[group][name]));
      return this.values.get(key);
    }
    this.pause();
    this.state.currentStep = name;
    const value = fn();
    this.state[group][name] = this.store(key, value);
    this.values.set(key, value);
    // Persist completed work BEFORE checking the time budget, otherwise a slow
    // late stage restarts forever despite having already returned its result.
    this.save(false);
    this.pause();
    return value;
  }
  stage(name, fn) { return this.cached('stages', name, fn); }
  step(name, fn) { return this.cached('steps', name, fn); }
  publish(report) {
    if (!this.state.report) {
      this.state.report = this.store('report', report);
      this.values.set('report', report);
    }
    this.save();
  }
  largeFiles(minBytes = 1024 ** 3) {
    const found = new Map();
    for (const size of [...Object.values(this.state.sizes), this.state.active?.result, ...Object.values(this.state.pending).map(row => row.result)]) {
      for (const row of size?.bigFiles || []) if (row.bytes >= minBytes) found.set(row.path, row);
    }
    return [...found.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 50);
  }
  measure(fs, path, { allowRootGit = false } = {}) {
    this.pause();
    const key = `${path}:${allowRootGit}`;
    if (this.state.sizes[key]) return this.state.sizes[key];
    if (this.state.active?.key !== key) {
      if (this.state.active) this.state.pending[this.state.active.key] = this.state.active;
      this.state.active = this.state.pending[key] || { key, path, stack: [path], result: { bytes: 0, files: 0, partial: false, maxMtime: 0, reviewMtime: 0, nestedRepo: false, bigFiles: [] } };
    }
    const active = this.state.active, r = active.result;
    let count = 0;
    while (active.stack.length) {
      // Even a few slow filesystem calls can exhaust the slice. The stack must
      // still own the next entry when pause saves it for the following run.
      this.pause();
      if (++count % 256 === 0) this.save(false);
      const p = active.stack.pop();
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) continue;
        r.maxMtime = Math.max(r.maxMtime, Number(st.mtimeMs) || 0);
        if (/(?:^|\/)(?:[^/]*\.xcresult|test-results|reports|results)(?:\/|$)/.test(p) || /(?:result|report).*\.(?:json|xml|html|txt)$/.test(basename(p))) r.reviewMtime = Math.max(r.reviewMtime, Number(st.mtimeMs) || 0);
        if (st.isDirectory()) {
          for (const entry of fs.readdirSync(p, { withFileTypes: true })) {
            if (entry.name === '.git' && (p !== path || !allowRootGit)) r.nestedRepo = true;
            if (!entry.isSymbolicLink()) active.stack.push(join(p, entry.name));
          }
        } else {
          r.bytes += Number.isFinite(st.blocks) ? Math.min(st.size, st.blocks * 512) : st.size;
          r.files++;
          if (st.size >= 1024 ** 3) {
            r.bigFiles ||= [];
            r.bigFiles.push({ path: p, bytes: st.size });
            r.bigFiles.sort((a, b) => b.bytes - a.bytes);
            r.bigFiles = r.bigFiles.slice(0, 50);
          }
        }
      } catch { r.partial = true; }
    }
    this.state.sizes[key] = r;
    delete this.state.pending[key];
    this.state.active = null;
    this.save(false);
    return r;
  }
  partial() {
    const folders = Object.entries(this.state.sizes).map(([key, size]) => ({ path: key.replace(/:(true|false)$/, ''), ...size }));
    // Parent totals contain children; count and show each top-level measured folder once.
    const paths = pathSet(folders.map(row => row.path));
    const roots = folders.filter(row => !hasAncestor(paths, row.path, false));
    for (const row of roots) {
      const match = row.path.slice(this.home.length).match(/^\/\.agent-bus\/(?:worktrees|cache)\/([^/]+)/);
      if (match) row.project = match[1];
    }
    const done = new Set(roots.map(row => row.path));
    if (this.state.active) roots.push({ path: this.state.active.path, ...this.state.active.result, partial: true });
    const known = new Set([...this.expected, ...done]);
    if (this.state.active) known.add(this.state.active.path);
    const measured = [...known].filter(path => hasAncestor(paths, path)).length;
    const progress = { measured, total: known.size, remaining: known.size - measured, phasesDone: Object.keys(this.state.stages).length, finishedSteps: Object.keys(this.state.stages), currentStep: this.state.currentStep || null };
    if (this.state.report) {
      if (!this.values.has('report')) this.values.set('report', this.restore(this.state.report));
      return { ...this.values.get('report'), partial: true, bigFilesPending: true, bigFiles: this.largeFiles(), progress };
    }
    return { generated: new Date(this.state.started).toISOString(), home: this.home, partial: true, progress,
      folders: roots, measuring: this.state.active?.path || '', plan: [], kept: [] };
  }
  finish() { this.state.complete = true; this.save(); }
}
