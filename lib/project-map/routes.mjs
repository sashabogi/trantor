// Routes of a hand-written server: the request path (P or pathname) compared with a literal, and the
// method with a verb. README.md beside this file lists the idioms it reads.
import { lineIndex } from './floorplan/mask.mjs';

const PATH_VAR = /\b(?:P|pathname)\b/;
const VERB = /^[A-Z]{3,7}$/;
const lineOf = lineIndex;
const Q = `["'\`]`;
const PATH_LIT = `\\/${/[^"'`\n]/.source}`;

/** String literals the text compares with the request path: [{path, exact}]. */
function pathsIn(text) {
  const out = [];
  const seen = new Set();
  const add = (p, exact) => { const k = `${exact}${p}`; if (!seen.has(k)) { seen.add(k); out.push({ path: p, exact }); } };
  const cmp = new RegExp(`${Q}(${PATH_LIT}{0,200}?)${Q}\\s*(?:!==?|===?)\\s*(?:P|pathname)\\b|\\b(?:P|pathname)\\s*(?:!==?|===?)\\s*${Q}(${PATH_LIT}{0,200}?)${Q}`, 'g');
  for (const m of text.matchAll(cmp)) add(m[1] || m[2], true);
  const prefix = new RegExp(`\\b(?:P|pathname)\\.startsWith\\(\\s*${Q}(${PATH_LIT}{0,200}?)${Q}\\s*\\)`, 'g');
  for (const m of text.matchAll(prefix)) add(m[1], false);
  const list = new RegExp(`\\[((?:\\s*${Q}${PATH_LIT}{0,200}?${Q}\\s*,?){1,300})\\]\\s*\\.\\s*(?:includes|has)\\(\\s*(?:P|pathname)\\s*\\)`, 'g');
  for (const m of text.matchAll(list)) {
    for (const lit of m[1].matchAll(new RegExp(`${Q}(${PATH_LIT}{0,200}?)${Q}`, 'g'))) add(lit[1], true);
  }
  return out;
}

/** Verbs the text compares with req.method. */
function methodsIn(text) {
  const out = new Set();
  const cmp = /\breq\.method\s*(?:!==?|===?)\s*["']([A-Za-z]{3,7})["']|\b["']([A-Za-z]{3,7})["']\s*(?:!==?|===?)\s*req\.method\b/g;
  for (const m of text.matchAll(cmp)) {
    const v = m[1] || m[2];
    if (VERB.test(v)) out.add(v);
  }
  const list = /\[\s*((?:["'][A-Za-z]{3,7}["']\s*,?\s*){1,8})\]\s*\.\s*includes\(\s*req\.method\s*\)/g;
  for (const m of text.matchAll(list)) {
    for (const v of m[1].matchAll(/["']([A-Za-z]{3,7})["']/g)) if (VERB.test(v[1])) out.add(v[1]);
  }
  return out;
}

/** Every `if (...)` in the source: { start, condEnd, end, cond, guard, parent }. */
export function ifNodes(src) {
  const nodes = [];
  const re = /\bif\s*\(/g;
  for (const m of src.matchAll(re)) {
    let depth = 1, i = m.index + m[0].length;
    for (; i < src.length && depth; i++) {
      if (src[i] === '(') depth++;
      else if (src[i] === ')') depth--;
    }
    if (depth) break;
    const condEnd = i - 1;
    let j = condEnd + 1;
    while (j < src.length && /\s/.test(src[j])) j++;
    let end;
    if (src[j] === '{') {
      let d = 1; j++;
      for (; j < src.length && d; j++) {
        if (src[j] === '{') d++;
        else if (src[j] === '}') d--;
      }
      end = j;
    } else {
      for (; j < src.length && src[j] !== ';' && src[j] !== '}'; j++);
      end = j + 1;
    }
    const body = src.slice(condEnd + 1, end).trim();
    nodes.push({ start: m.index, condEnd, end, cond: src.slice(m.index + m[0].length - 1, condEnd), guard: /^return\s+false\s*;?/.test(body), returns: /^return\b/.test(body) });
  }
  for (const n of nodes) {
    n.parent = null;
    let best = null;
    for (const o of nodes) {
      if (o === n || o.start >= n.start || o.end <= n.end) continue;
      if (!best || o.start > best.start) best = o;
    }
    n.parent = best;
  }
  return nodes;
}

// Split on || not inside parens: a dispatch's alternatives each pair their own paths and
// methods; a plain a || b guard lists bail criteria whose complement is the product of all.
const segments = (cond) => {
  const out = [];
  let depth = 0, last = 0;
  for (let i = 0; i < cond.length; i++) {
    if (cond[i] === '(') depth++;
    else if (cond[i] === ')') depth--;
    else if (cond[i] === '|' && cond[i + 1] === '|' && depth <= 1) { out.push(cond.slice(last, i)); last = i + 2; i++; }
  }
  out.push(cond.slice(last));
  return out;
};

/** `const isChat = P === "/a" || P === "/b";` — aliases for path comparisons. */
function aliasPaths(src) {
  const aliases = new Map();
  const decl = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*((?:\s*P\s*===?\s*["'`](?:\/[^"'`\n]{0,200}?)["'`]\s*|\|\|)+);/g;
  for (const m of src.matchAll(decl)) {
    const paths = [...m[2].matchAll(/P\s*===?\s*["'`](\/[^"'`\n]{0,200}?)["'`]/g)].map((x) => x[1]);
    if (paths.length) aliases.set(m[1], paths);
  }
  return aliases;
}

/** `const WRITES = { "/propose": fn, ... }` used as WRITES[P] / Object.hasOwn(WRITES, P). */
function pathTables(src) {
  const tables = new Map();
  const decl = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*\{([^}]{0,4000})\}/g;
  for (const m of src.matchAll(decl)) {
    const paths = [...m[2].matchAll(/["'`](\/[^"'`\n]{0,200}?)["'`]\s*:/g)].map((x) => x[1]);
    if (!paths.length) continue;
    const used = new RegExp(`(?:\\b${m[1]}\\s*\\[\\s*(?:P|pathname)\\s*\\]|Object\\.hasOwn\\(\\s*${m[1]}\\s*,\\s*(?:P|pathname)\\s*\\)|\\b${m[1]}\\s*\\.\\s*(?:has|includes)\\(\\s*(?:P|pathname)\\s*\\))`);
    if (used.test(src)) tables.set(m[1], paths);
  }
  return tables;
}

/** `const verify = /^\/dispatch\/([^/]+)\/(verify|acceptance)$/.exec(P);` — a boolean that
 * says the path matched a regex; used as if (req.method === 'POST' && verify). */
function matchAliases(src) {
  const aliases = new Map();
  const decl = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(\/((?:\\\/|\[[^\]]{0,60}\]|[^/\n])+?)\/[a-z]*|([A-Za-z_$][\w$]*))\s*\.exec\(\s*(?:P|pathname)\s*\)/g;
  for (const m of src.matchAll(decl)) {
    const raw = m[3] !== undefined ? m[3] : regexConsts(src).get(m[4]);
    if (raw == null) continue;
    const routes = regexToRoutes(raw);
    if (routes.length) aliases.set(m[1], routes);
  }
  return aliases;
}

/** `const PATH = /^\/x\/([^/]+)$/;` — named regexes the source execs against the path. */
function regexConsts(src) {
  const consts = new Map();
  const decl = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*\/((?:\\\/|\[[^\]]{0,60}\]|[^/\n])+?)\/[a-z]*/g;
  for (const m of src.matchAll(decl)) consts.set(m[1], m[2]);
  return consts;
}

/** A regex pattern over the path becomes route templates: captures become :param, literal
 * alternations (verify|acceptance) become one template per choice, and an optional trailing
 * alternation (?:/(a|b))? expands into one template per choice. */
function regexToRoutes(raw) {
  let pat = raw.replace(/\\\//g, '/');
  if (pat.startsWith('^')) pat = pat.slice(1);
  if (pat.endsWith('$')) pat = pat.slice(0, -1);
  const optAlts = [];
  const opt = /\(\?:\/\(?([\w|-]+)\)?\)\?/g;
  for (const m of pat.matchAll(opt)) optAlts.push(...m[1].split('|'));
  pat = pat.replace(opt, '');
  const groups = [];
  pat = pat.replace(/\(([\w|-]+)\)/g, (_, words) => { groups.push(words.split('|')); return '@'; });
  let scanned = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '(') {
      let depth = 1, j = i + 1;
      for (; j < pat.length && depth; j++) { if (pat[j] === '(') depth++; else if (pat[j] === ')') depth--; }
      scanned += ':param';
      i = j - 1;
      continue;
    }
    scanned += c;
  }
  if (!scanned.startsWith('/')) return [];
  let templates = [scanned];
  for (const words of groups) templates = templates.flatMap((t) => words.map((w) => t.replace('@', w)));
  const base = templates[0];
  return [...templates, ...optAlts.map((a) => `${base}/${a}`)];
}

/**
 * Routes the source can receive: [{ method, path, exact, line }]. method "*" says the server
 * answers the path without one method comparison naming it; :param marks a variable part.
 */
export function extractServerRoutes(src) {
  const nodes = ifNodes(src);
  const at = lineOf(src);
  const routes = [];
  const seen = new Set();
  const push = (method, path, exact, line) => {
    if (!path.startsWith('/')) return;
    const k = `${method} ${exact ? 'e' : 'p'}${path}`;
    if (seen.has(k)) return;
    seen.add(k);
    routes.push({ method, path, exact, line });
  };
  const aliases = aliasPaths(src);
  const tables = pathTables(src);
  const regexes = regexConsts(src);
  const matches = matchAliases(src);
  const aliasOrTablePaths = (part) => {
    const out = [];
    const named = (m) => { for (const [name, paths] of m) if (new RegExp(`\\b${name}\\b`).test(part)) out.push(...paths.map((p) => ({ path: p, exact: true }))); };
    named(aliases);
    named(tables);
    named(matches);
    return out;
  };
  const siblingMethods = (n) => {
    // method guards next to a path check: if (P !== "/x") return false; if (req.method !== "POST") return false;
    const out = new Set();
    for (const o of nodes) {
      if (o === n || (o.parent || null) !== (n.parent || null)) continue;
      if (pathsIn(o.cond).length || aliasOrTablePaths(o.cond).length) continue;
      if (!(o.guard || o.returns)) continue;
      if (!/!==|^(\(|\s*)!/.test(o.cond)) continue;
      if (n.guard ? o.start < n.start : o.start > n.start) continue;
      if (Math.abs(o.start - n.start) > 4000) continue;
      for (const v of methodsIn(o.cond)) out.add(v);
    }
    return out;
  };
  // the route-function idiom, after the path guard: if (P !== "/x") return false; then
  // if (req.method === "GET") return …; if (req.method !== "POST") return 405; — the
  // dispatches that follow in the same block name the methods of the guarded path.
  const followingDispatchMethods = (n) => {
    const out = new Set();
    for (const o of nodes) {
      if (o === n || (o.parent || null) !== (n.parent || null)) continue;
      if (o.start <= n.start) continue;
      if (o.start - n.end > 6000) break;
      if (pathsIn(o.cond).length || aliasOrTablePaths(o.cond).length) break;
      for (const v of methodsIn(o.cond)) out.add(v);
    }
    return out;
  };
  // and the complement: if (P === "/x") { … if (req.method === "GET") … if (req.method !== "POST") … }
  // — method ifs nested in the path block name its methods.
  const nestedDispatchMethods = (n) => {
    const out = new Set();
    for (const o of nodes) {
      if (o === n || o.start <= n.start || o.end > n.end) continue;
      if (pathsIn(o.cond).length || aliasOrTablePaths(o.cond).length) continue;
      for (const v of methodsIn(o.cond)) out.add(v);
    }
    return out;
  };
  for (const n of nodes) {
    if (!PATH_VAR.test(n.cond) && !aliasOrTablePaths(n.cond).length && !/\b[A-Za-z_$][\w$]*\.exec\(\s*(?:P|pathname)\s*\)/.test(n.cond)) continue;
    const negated = /^\(\s*!\s*\(/.test(n.cond);
    let cond = n.cond;
    if (negated) cond = cond.replace(/^\(\s*!\s*\(/, '(').replace(/\)\s*$/, '');
    const parts = n.guard && !negated ? [cond] : segments(cond);
    const inherited = new Set();
    for (let p = n.parent; p; p = p.parent) {
      // a method branch like if (req.method === "GET") { if (P === "/x") ... } hands its one
      // verb down; a multi-verb body check (req.method === "POST" || "PUT") is not a branch.
      if (/\|\|/.test(p.cond)) continue;
      const verbs = [...methodsIn(p.cond)];
      if (verbs.length === 1) inherited.add(verbs[0]);
    }
    for (const part of parts) {
      const paths = [...pathsIn(part), ...aliasOrTablePaths(part)];
      if (!paths.length) continue;
      const methods = new Set(methodsIn(part));
      for (const v of inherited) methods.add(v);
      if (!methods.size && n.guard) for (const v of siblingMethods(n)) methods.add(v);
      if (n.guard && paths.length === 1) for (const v of followingDispatchMethods(n)) methods.add(v);
      if (!methods.size && !n.guard) for (const v of nestedDispatchMethods(n)) methods.add(v);
      if (!methods.size && paths.length === 1) {
        // one path, method guarded next door: be honest, not silent
        for (const v of siblingMethods(n)) methods.add(v);
      }
      if (!methods.size) continue;
      // an indexed regex-match alias narrows its verb: match[2] speaks for the sub-paths,
      // !match[2] for the bare path (GET /dispatch/:id with match[2] unset).
      const fromMatch = aliasOrTablePaths(part).length && [...matches.keys()].some((name) => new RegExp(`\\b${name}\\b`).test(part));
      if (fromMatch && methods.size > 1) {
        for (const m of part.matchAll(/req\.method\s*(?:!==?|===?)\s*["']([A-Z]{3,7})["']/g)) {
          const ctx = part.slice(Math.max(0, m.index - 30), m.index + 40);
          const indexed = /\w+\[\d+\]/.exec(ctx);
          const negated = /!\w+\[\d+\]/.test(ctx);
          const targets = paths.filter((p) => indexed && !negated ? p.path.includes('/', p.path.indexOf('/', 1) + 1) : !p.path.slice(1).includes('/'));
          for (const p of targets) push(m[1], p.path, p.exact, at(n.start));
        }
        continue;
      }
      for (const method of methods) for (const p of paths) push(method, p.path, p.exact, at(n.start));
    }
  }
  // pairs compared in one expression, not only inside an if
  if (src.includes('req.method')) {
    const pair = new RegExp(`\\breq\\.method\\s*(?:!==?|===?)\\s*["']([A-Z]{3,7})["']\\s*&&\\s*\\b(?:P|pathname)\\s*(?:!==?|===?)\\s*${Q}(${PATH_LIT}{0,200}?)${Q}|\\b(?:P|pathname)\\s*(?:!==?|===?)\\s*${Q}(${PATH_LIT}{0,200}?)${Q}\\s*&&\\s*req\\.method\\s*(?:!==?|===?)\\s*["']([A-Z]{3,7})["']`, 'g');
    for (const m of src.matchAll(pair)) push(m[1] || m[4], m[2] || m[3], true, at(m.index));
  }
  // regexes over the path: inline literals and named consts
  if (src.includes('.exec(')) {
    for (const call of src.matchAll(/\bexec\(\s*(?:P|pathname)\s*\)/g)) {
      let i = call.index - 1;
      while (i >= 0 && /\s/.test(src[i])) i--;
      if (src[i] === '.') { i--; while (i >= 0 && /\s/.test(src[i])) i--; }
      let raw = null;
      if (src[i] === '/') {
        let j = i - 1, inClass = false;
        for (; j >= Math.max(0, i - 400); j--) {
          const c = src[j];
          if (c === '\n') break;
          if (c === ']') inClass = true;
          else if (c === '[') inClass = false;
          else if (c === '/' && !inClass && src[j - 1] !== '\\') break;
        }
        if (j >= 0 && src[j] === '/') raw = src.slice(j + 1, i);
      } else {
        let j = i;
        while (j >= 0 && /[\w$]/.test(src[j])) j--;
        const name = src.slice(j + 1, i + 1);
        if (regexes.has(name)) raw = regexes.get(name);
      }
      if (raw == null) continue;
      const methods = new Set();
      const node = nodes.find((n) => n.start <= call.index && call.index <= n.end);
      for (let q = node; q; q = q.parent) for (const v of methodsIn(q.cond)) methods.add(v);
      const verbs = methods.size ? [...methods] : ['*'];
      for (const p of regexToRoutes(raw)) for (const v of verbs) push(v, p, true, at(call.index));
    }
  }
  // named path collections checked by membership: const paths = new Set([...]); if (!paths.has(P)) ...
  if (/(?:\.(?:has|includes)\(\s*(?:P|pathname)\s*\))/.test(src)) {
    for (const use of src.matchAll(/\b([A-Za-z_$][\w$]*)\.(?:has|includes)\(\s*(?:P|pathname)\s*\)/g)) {
      const decl = new RegExp(`\\b(?:const|let|var)\\s+${use[1]}\\s*=\\s*(?:new\\s+Set\\(\\s*)?\\[([^\\]]{0,4000})\\]`, 'm').exec(src);
      if (!decl) continue;
      const methods = new Set();
      const node = nodes.find((n) => n.start <= use.index && use.index <= n.end);
      for (let q = node; q; q = q.parent) for (const v of methodsIn(q.cond)) methods.add(v);
      const verbs = methods.size ? [...methods] : ['*'];
      for (const lit of decl[1].matchAll(new RegExp(`${Q}(${PATH_LIT}{0,200}?)${Q}`, 'g'))) {
        for (const v of verbs) push(v, lit[1], true, at(use.index));
      }
    }
  }
  // method-tagged arrays: [...paths].map(path => `GET ${path}`)
  if (src.includes('.map(')) {
    for (const tpl of src.matchAll(/`([A-Z]{3,7}) \$\{[\w$]+\}`/g)) {
      const from = Math.max(0, tpl.index - 8000);
      const arr = new RegExp(`\\[((?:\\s*${Q}${PATH_LIT}{0,200}?${Q}\\s*,?){1,300})\\]\\s*\\.map\\(\\s*[\\w$]+\\s*=>\\s*$`).exec(src.slice(from, tpl.index));
      if (!arr) continue;
      for (const lit of arr[1].matchAll(new RegExp(`${Q}(${PATH_LIT}{0,200}?)${Q}`, 'g'))) push(tpl[1], lit[1], true, at(tpl.index));
    }
  }
  return routes;
}
