import { useMemo } from "react";
import { ChevronRight, Search, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { FileRow } from "./MapFiles";
import { KindSign } from "./MapCard";
import { NO_SUMMARY, type MapFile, type MapIndex, type MapPart } from "./model";

const MOST = 40;
type Hit<T> = { row: T; score: number };
/** Every word must appear; a hit in the name comes before one in the purpose, and that before one in the path. */
function find<T>(rows: Iterable<T>, words: string[], texts: (row: T) => readonly [string, string, string]): T[] {
  const hits: Hit<T>[] = [];
  for (const row of rows) {
    const [name, summary, path] = texts(row).map(t => t.toLowerCase());
    let score = 0;
    for (const word of words) {
      const own = name.startsWith(word) ? 6 : name.includes(word) ? 4 : summary.includes(word) ? 2 : path.includes(word) ? 1 : 0;
      if (!own) { score = 0; break; }
      score += own;
    }
    if (score) hits.push({ row, score });
  }
  return hits.sort((a, b) => b.score - a.score).map(h => h.row);
}
export function searchMap(index: MapIndex, query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { parts: [], files: [] };
  return {
    parts: find<MapPart>(index.part.values(), words, p => [p.name, p.summary, ""]),
    files: find<MapFile>(index.map.files, words, f => [f.name, f.summary, f.path]),
  };
}

export function SearchField({ query, change }: { query: string; change: (query: string) => void }) {
  return <label className="pmap-find"><Icon icon={Search} size={14} /><input type="text" value={query} placeholder="Find a part or a file" aria-label="Find a part or a file" spellCheck={false}
    onChange={e => change(e.target.value)} onKeyDown={e => { if (e.key === "Escape" && query) { e.stopPropagation(); change(""); } }} />
    {query && <button type="button" aria-label="Clear the search" onClick={() => change("")}><Icon icon={X} size={14} /></button>}</label>;
}
export function SearchPanel({ index, query, go, openFile }: { index: MapIndex; query: string; go: (id: string) => void; openFile: (path: string) => void }) {
  const { parts, files } = useMemo(() => searchMap(index, query), [index, query]);
  return <aside className="pmap-panel" aria-label="Found on the map">
    {!parts.length && !files.length && <p className="pmap-none" role="status">Nothing on the map has “{query.trim()}” in its name, purpose or path.</p>}
    {parts.length > 0 && <section><h3>Parts<span>{parts.length}</span></h3><ul>{parts.slice(0, MOST).map(p => <li key={p.id}><button type="button" className="pmap-next" onClick={() => go(p.id)}><KindSign kind={p.kind} /><span><strong>{p.name}</strong><small>{p.summary || NO_SUMMARY}</small></span><Icon icon={ChevronRight} size={14} /></button></li>)}</ul></section>}
    {files.length > 0 && <section><h3>Files<span>{files.length}</span></h3><ul>{files.slice(0, MOST).map(f => <li key={f.path}><FileRow file={f} open={openFile} /></li>)}</ul>
      {files.length > MOST && <p className="pmap-none">The first {MOST} are shown. Another word narrows it down.</p>}</section>}
  </aside>;
}
