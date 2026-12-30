import { useCallback, useEffect, useRef, useState } from "react";
import type { LiveApi } from "./api";
import type { LiveItem } from "./model";
import { filtered, mergeFirst, NO_FILTER, type LibraryCounts, type LibraryFilter, type LibraryItem } from "./library";

type Held = { key: string; items: LibraryItem[]; page: number; pages: number; total: number; counts: LibraryCounts; error: boolean };
const NOTHING: Omit<Held, "key"> = { items: [], page: 0, pages: 1, total: 0, counts: { groups: [], marks: { waits: 0, approved: 0, old: 0 } }, error: false };
/** News of a running job come in bursts; one read answers them all. */
export const NEWS_GAP = 1_500;
const SEARCH_WAIT = 250;

export type Library = ReturnType<typeof useLibrary>;
/** The things of a project, page by page. `news` is the list the event stream renews; a new one means something happened. */
export function useLibrary(api: LiveApi, project: string, news: LiveItem[], active: boolean) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [filter, setFilter] = useState<LibraryFilter>(NO_FILTER);
  const [asked, setAsked] = useState("");
  const [busy, setBusy] = useState(false);
  const { group, mark, app } = filter, key = JSON.stringify([project, group, mark, app, asked]);
  const [held, setHeld] = useState<Held>({ key: "", ...NOTHING });
  const run = useRef(0), last = useRef(0), scroll = useRef(0);
  useEffect(() => { const timer = setTimeout(() => setAsked(filter.q.trim()), filter.q ? SEARCH_WAIT : 0); return () => clearTimeout(timer); }, [filter.q]);
  const read = useCallback(async (page: number) => {
    const mine = ++run.current;
    setBusy(true);
    if (page === 1) last.current = Date.now();
    try {
      const answer = await api.library(project, { group, mark, app, q: asked }, page);
      if (mine !== run.current) return;
      setSupported(answer !== null);
      if (answer) setHeld(now => {
        const before = now.key === key ? now : { key, ...NOTHING }, deep = answer.pages > 1 && before.page > 1;
        const items = page > 1 ? [...before.items, ...answer.items.filter(i => !before.items.some(b => b.id === i.id))] : deep ? mergeFirst(answer.items, before.items) : answer.items;
        return { key, items, page: Math.max(page, deep ? before.page : 1), pages: answer.pages, total: answer.total, counts: answer.counts, error: false };
      });
    } catch {
      if (mine === run.current) setHeld(now => ({ ...now.key === key ? now : { key, ...NOTHING }, error: true }));
    } finally { if (mine === run.current) setBusy(false); }
  }, [api, project, group, mark, app, asked, key]);
  useEffect(() => { if (active && supported !== false) void read(1); }, [read, active, supported === false]);
  // A read that waits its turn asks for what is chosen by then, not for what was chosen when the news came.
  const latest = useRef(read); latest.current = read;
  const first = useRef(true);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!active || supported === false) return;
    const timer = setTimeout(() => void latest.current(1), Math.max(0, last.current + NEWS_GAP - Date.now()));
    return () => clearTimeout(timer);
  }, [news]);
  const shown = held.key === key ? held : { ...held, items: [], page: 0, pages: 1, total: 0, error: false };
  // Before the first page is here nobody knows; an empty list's end is always near and would ask for page two at once.
  const more = shown.page > 0 && shown.page < shown.pages;
  return {
    supported, filter, busy, more, error: shown.error, loaded: shown.page > 0, total: shown.total, counts: shown.counts, scroll,
    all: shown.items,
    home: !filtered(filter),
    choose: useCallback((patch: Partial<LibraryFilter>) => { scroll.current = 0; setFilter(now => ({ ...now, ...patch })); }, []),
    next: useCallback(() => { if (!busy && more) void read(held.page + 1); }, [busy, more, read, held.page]),
    again: useCallback(() => void read(1), [read]),
  };
}
/** The home page shows a few of each group. What page one does not hold is asked for once per group, and again when its count changes. */
export function useSamples(api: LiveApi, project: string, library: Library, most: number) {
  const [extra, setExtra] = useState<Record<string, LibraryItem[]>>({});
  const asked = useRef(new Map<string, number>());
  const { all, counts, more, home } = library;
  const named = [...counts.groups.map(g => ({ key: g.name, ask: { group: g.name }, count: g.count, held: all.filter(i => i.group === g.name).length })),
    { key: "waits", ask: { mark: "waits" as const }, count: counts.marks.waits, held: all.filter(i => i.mark === "waits").length }];
  const missing = home && more ? named.filter(g => g.held < Math.min(g.count, g.key === "waits" ? g.count : most) && asked.current.get(g.key) !== g.count) : [];
  const wanted = missing.map(g => `${g.key} ${g.count}`).join("\n");
  useEffect(() => {
    for (const { key, ask, count } of missing) {
      asked.current.set(key, count);
      void api.library(project, ask).then(answer => { if (answer && asked.current.get(key) === count) setExtra(now => ({ ...now, [key]: answer.items })); }).catch(() => { asked.current.delete(key); });
    }
  }, [api, project, wanted]);
  return (key: string) => mergeFirst(all.filter(i => key === "waits" ? i.mark === "waits" : i.group === key), (extra[key] ?? []).filter(i => !all.some(a => a.id === i.id)));
}
