// Small, masked call-site excerpts let the flow pass distinguish actual calls
// from imports. Follow cross-part dependencies from request/command entry files.
import { readFileSync, realpathSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { inputKind, dataExcerpt } from './input-shape.mjs';
import { maskSecrets } from './floorplan/mask.mjs';

export const productRank=g=>/(?:^|\/)(?:tests?|__tests__|fixtures?|e2e)(?:\/|$)/i.test(g.id) ? 3 : /^(?:docs?|skills)(?:\/|$)/i.test(g.id) ? 2 : g.kind==='tool' || /^(?:bin|tools|scripts)(?:\/|$)/i.test(g.id) ? 1 : 0;
export function flowSources(root, groups, limit = 16) {
  if (!root) return [];
  const ranks=new Map(groups.map(g=>[g.id,productRank(g)]));
  const files = groups.flatMap(g => g.files.map(f => ({ ...f, part: g.id })));
  const byPath = new Map(files.map(f => [f.path, f]));
  const crossings = file => (file.imports || []).filter(i => byPath.has(i.resolved) && byPath.get(i.resolved).part !== file.part);
  const depth=(file,seen=new Set(),left=3)=>{if(!left)return 0;const next=crossings(file).map(i=>byPath.get(i.resolved)).filter(f=>!seen.has(f.part));return next.length ? 1+Math.max(...next.slice(0,8).map(f=>depth(f,new Set([...seen,file.part]),left-1))) : 0;};
  const entries = files.filter(f => f.routes?.length || /(?:bin\/|cli|command|button|page|view|index|screen|compose|message)/i.test(f.path) && (!/(?:^|\/)index\.[cm]?[jt]s$/i.test(f.path) || f.role==='app' || f.path.startsWith('bin/')));
  const scores=new Map(entries.map(f=>[f.path,depth(f)]));
  entries.sort((a,b)=>ranks.get(a.part)-ranks.get(b.part) || scores.get(b.path)-scores.get(a.path) || (b.routes?.length||0)-(a.routes?.length||0) || a.path.localeCompare(b.path));
  const selected=[],families=new Set(),seen=new Set();
  const take=f=>{if(!seen.has(f.path) && selected.length<limit){selected.push(f);seen.add(f.path);}};
  for(const f of entries){const family=f.part.split('/')[0];if(families.has(family) || !crossings(f).length)continue;families.add(family);take(f);if(selected.length===4)break;}
  if(!selected.length)for(const f of entries.slice(0,4))take(f);
  for(let at=0;at<selected.length && selected.length<limit;at++){
    const targets=crossings(selected[at]).map(i=>byPath.get(i.resolved)).sort((a,b)=>ranks.get(a.part)-ranks.get(b.part) || crossings(b).length-crossings(a).length);
    const parts=new Set();for(const f of targets){if(parts.has(f.part) || seen.has(f.path))continue;parts.add(f.part);take(f);if(parts.size===2)break;}
  }
  return selected.map(file=>({path:file.path,part:file.part,entry:entries.some(f=>f.path===file.path),code:callExcerpt(root,file,crossings(file))})).filter(f=>f.code);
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
    const clauses=[...raw.matchAll(/import\s+([\s\S]*?)\s+from\s*['"]([^'"]+)['"]/g)].filter(m=>imports.some(i=>i.spec===m[2])).flatMap(m=>m[1].replace(/[{}*]/g,'').split(',').map(n=>n.trim().split(/\s+as\s+/).at(-1)).filter(n=>/^[\w$]+$/.test(n)));
    const names = [...clauses,...imports.flatMap(i => Object.keys(i.locals || {}).length ? Object.keys(i.locals) : i.names || [])];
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
