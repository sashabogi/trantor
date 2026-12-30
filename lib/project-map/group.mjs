// Grouping: files become the map's parts. The first folder name is the part; its kind is a
// plain guess from the name (a server folder is a server), and every guess a reader might
// question is recorded so the map says "not sure" instead of guessing silently.
const SERVER_DIRS = /^(hub|server|api|backend|services?)$/i;
const APP_DIRS = /^(app|web|desktop|ios|android|client|frontend|ui|src)$/i;
const LIB_DIRS = /^(lib|libs|pkg|shared|packages|core|common|modules?)$/i;
const TOOL_DIRS = /^(bin|tools?|scripts?|cli)$/i;
const DATA_DIRS = /^(data|db|fixtures?|seeds?)$/i;
const TEST_DIRS = /^(test|tests?|__tests__|spec|e2e)$/i;

export const KINDS = ['app', 'server', 'library', 'tool', 'data', 'outside'];

export function guessKind(partId) {
  if (SERVER_DIRS.test(partId)) return 'server';
  if (APP_DIRS.test(partId)) return 'app';
  if (LIB_DIRS.test(partId)) return 'library';
  if (TOOL_DIRS.test(partId)) return 'tool';
  if (DATA_DIRS.test(partId)) return 'data';
  if (TEST_DIRS.test(partId)) return 'tool';
  return 'library';
}

/** Group scan files into parts: [{ id, kind, files, parent? }], id sorted. A part that keeps
 * more than 15% of the project's code files is split along its second folder, so no big
 * "shared libraries" part swallows the map; children carry parent = the part they came from. */
export function groupFiles(scanFiles) {
  const eligible=scanFiles.filter(f=>['code','config','docs','data'].includes(f.category) && !f.tooLarge);
  if (eligible.length < 40) return smallGroups(eligible);
  const byPart = new Map();
  for (const f of scanFiles) {
    if (!eligible.includes(f)) continue;
    const id = f.path.includes('/') ? f.path.split('/')[0] : 'root';
    if (!byPart.has(id)) byPart.set(id, []);
    byPart.get(id).push(f);
  }
  const groups = [...byPart.entries()]
    .map(([id, files]) => ({ id, kind: guessKind(id), files: files.sort((a, b) => a.path.localeCompare(b.path)) }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const codeTotal = groups.reduce((s, g) => s + g.files.filter((f) => f.category === 'code').length, 0);
  if (codeTotal < 20) return groups;
  const out = [];
  // a group covers paths with `depth` known leading segments (its id); while it keeps more
  // than 15% of the code it splits along the next segment, so nested folders like
  // desktop/src/pages become their own parts instead of one giant "desktop" part.
  const splitDeep = (g, depth) => {
    const code = g.files.filter((f) => f.category === 'code').length;
    if (depth >= 4 || code <= codeTotal * 0.15) { out.push(g); return; }
    const bySub = new Map();
    const direct = [];
    for (const f of g.files) {
      const segs = f.path.split('/');
      if (segs.length > depth + 1) {
        const sub = segs[depth];
        if (!bySub.has(sub)) bySub.set(sub, []);
        bySub.get(sub).push(f);
      } else direct.push(f);
    }
    if (!bySub.size) { out.push(g); return; }
    if (direct.length) out.push({ ...g, files: direct.sort((a, b) => a.path.localeCompare(b.path)) });
    for (const [sub, files] of [...bySub.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      const kind = guessKind(sub);
      splitDeep({ id: `${g.id}/${sub}`, kind: kind === 'library' ? g.kind : kind, files: files.sort((a, b) => a.path.localeCompare(b.path)), parent: g.id }, depth + 1);
    }
  };
  for (const g of groups) splitDeep(g, 1);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Per-part language shares, by lines of code. */
export function languageShares(part) {
  const totals = new Map();
  for (const f of part.files) {
    if (f.category !== 'code' || !f.loc) continue;
    const name = { javascript: 'JavaScript', typescript: 'TypeScript', python: 'Python', rust: 'Rust', swift: 'Swift', go: 'Go', java: 'Java', kotlin: 'Kotlin', ruby: 'Ruby', php: 'PHP', csharp: 'C#', cpp: 'C++', c: 'C', shell: 'Shell', sql: 'SQL', html: 'HTML', css: 'CSS' }[f.lang] || 'Other';
    totals.set(name, (totals.get(name) || 0) + f.loc);
  }
  const sum = [...totals.values()].reduce((a, b) => a + b, 0);
  if (!sum) return [];
  return [...totals.entries()].map(([name, loc]) => ({ name, share: Math.round((loc / sum) * 1000) / 1000 })).sort((a, b) => b.share - a.share);
}

const SMALL_PARTS = {
  app: {id:'app',kind:'app',label:'Pages people use'},
  server: {id:'server',kind:'server',label:'Requests and answers'},
  library: {id:'shared',kind:'library',label:'Shared calculations and rules'},
  data: {id:'data',kind:'data',label:'Stored information'},
  tool: {id:'tools',kind:'tool',label:'Project tools and checks'},
  docs: {id:'guide',kind:'library',label:'Instructions and notes'},
};
function smallGroups(files) {
  const groups=new Map();
  for (const file of files) {
    const folder=file.path.split('/')[0];
    const kind=file.role || (file.category==='data' ? 'data' : guessKind(folder));
    const definition=SMALL_PARTS[kind] || SMALL_PARTS.library;
    if (!groups.has(definition.id)) groups.set(definition.id,{...definition,files:[]});
    groups.get(definition.id).files.push(file);
  }
  return [...groups.values()].map(g=>({...g,files:g.files.sort((a,b)=>a.path.localeCompare(b.path))})).sort((a,b)=>a.id.localeCompare(b.id));
}
