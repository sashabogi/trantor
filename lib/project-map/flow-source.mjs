// Small, masked call-site excerpts let the flow pass distinguish actual calls
// from imports. Follow cross-part dependencies from request/command entry files.
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { inputKind, dataExcerpt } from './input-shape.mjs';
import { maskSecrets } from './floorplan/mask.mjs';

export function flowSources(root, groups, limit = 10) {
  if (!root) return [];
  const files = groups.flatMap(g => g.files.map(f => ({ ...f, part: g.id })));
  const byPath = new Map(files.map(f => [f.path, f]));
  const crossings = file => (file.imports || []).filter(i => byPath.has(i.resolved) && byPath.get(i.resolved).part !== file.part);
  const entries = files.filter(f => f.routes?.length || /(?:bin\/|cli|command|button|page|view|index)/i.test(f.path));
  const score = f => Math.max(0, ...crossings(f).map(i => byPath.get(i.resolved).part.split('/').length));
  entries.sort((a, b) => score(b) - score(a) || (b.routes?.length || 0) - (a.routes?.length || 0) || a.path.localeCompare(b.path));
  const selected = entries.slice(0, 2), seen = new Set(selected.map(f => f.path));
  for (let at = 0; at < selected.length && selected.length < limit; at++) {
    const perPart = new Map();
    for (const imp of crossings(selected[at])) {
      const file = byPath.get(imp.resolved), count = perPart.get(file.part) || 0;
      if (seen.has(file.path) || count >= 2) continue;
      selected.push(file); seen.add(file.path); perPart.set(file.part, count + 1);
      if (selected.length === limit) break;
    }
  }
  return selected.map(file => ({ path: file.path, part: file.part, code: callExcerpt(root, file, crossings(file)) })).filter(f => f.code);
}

function callExcerpt(root, file, imports) {
  try {
    const base = realpathSync(root), full = realpathSync(resolve(base, file.path));
    if (!full.startsWith(base + sep)) return null;
    const raw = readFileSync(full, 'utf8');
    if (raw.includes('\0') || raw.length > 2 * 1024 * 1024) return null;
    if (inputKind(file)!=='source') return dataExcerpt(raw,file) || `File: ${file.path}`;
    const lines = maskSecrets(raw, file).split('\n'), selected = new Map();
    let size = 0;
    const around = (line, before = 4, after = 8) => {
      for (let i = Math.max(0, line - before); i <= Math.min(lines.length - 1, line + after); i++) {
        const text = `${i + 1}: ${lines[i]}`;
        if (!selected.has(i) && size + text.length < 3000) { selected.set(i, text); size += text.length + 1; }
      }
    };
    // Entry actions and their bodies precede common helpers such as error checks.
    const routeLines = [...new Set((file.routes || []).map(r => Math.max(0, (r.line || 1) - 1)))];
    for (const line of routeLines.slice(0, 3)) around(line, 2, 25);
    const names = imports.flatMap(i => Object.keys(i.locals || {}).length ? Object.keys(i.locals) : i.names || []);
    // Lower-case call names before schema declarations; imports alone prove no execution.
    names.sort((a, b) => Number(/^[A-Z]/.test(a)) - Number(/^[A-Z]/.test(b)));
    for (const name of names) {
      if (!/^[\w$]+$/.test(name)) continue;
      const call = new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\s*(?:\\(|\\.)`);
      for (let i = 0; i < lines.length; i++) if (!/^\s*import\b/.test(lines[i]) && call.test(lines[i])) around(i);
    }
    for (let i = 0; i < lines.length; i++) if (/^\s*(?:export\s+)?(?:async\s+)?function\b/.test(lines[i])) around(i, 0, 10);
    if (!selected.size) around(0, 0, 15);
    return [...selected.entries()].sort((a, b) => a[0] - b[0]).map(([, text]) => text).join('\n');
  } catch { return null; }
}
