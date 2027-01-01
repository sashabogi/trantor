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
export function useLibrary(api: LiveApi, project: string, news: LiveItem[], active: boolean, visible: boolean, allPress = 0) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [filter, setFilter] = useState<LibraryFilter>(() => allPress > 0 ? { ...NO_FILTER, all: true } : NO_FILTER);
  const lastAll = useRef(allPress);
  useEffect(() => {
    if (allPress === lastAll.current) return;
    lastAll.current = allPress;
    if (allPress > 0) { scroll.current = 0; setFilter({ ...NO_FILTER, all: true }); }
  }, [allPress]);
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
  const done = useRef<typeof read | null>(null);
  useEffect(() => {
    if (!active) done.current = null;
    // Coming back into sight asks for nothing here, unless the question changed meanwhile.
    if (!active || !visible || supported === false || done.current === read) return;
    done.current = read; void read(1);
  }, [read, active, visible, supported === false]);
  // A read that waits its turn asks for what is chosen by then, not for what was chosen when the news came.
  const latest = useRef(read); latest.current = read;
  const known = useRef(news), slept = useRef(false);
  useEffect(() => {
    const fresh = known.current !== news, back = visible && slept.current;
    known.current = news; slept.current = !visible;
    if (!active || !visible || supported === false || !fresh && !back) return;
    // Back in sight the news are on their way and start their own read; without them this one asks.
    const timer = setTimeout(() => void latest.current(1), fresh ? Math.max(0, last.current + NEWS_GAP - Date.now()) : NEWS_GAP);
    return () => clearTimeout(timer);
  }, [news, visible]);
  const shown = held.key === key ? held : { ...held, items: [], page: 0, pages: 1, total: 0, error: false };
  // Before the first page is here nobody knows; an empty list's end is always near and would ask for page two at once.
  const more = shown.page > 0 && shown.page < shown.pages;
  return {
    supported, filter, busy, more, visible, error: shown.error, loaded: shown.page > 0, total: shown.total, counts: shown.counts, scroll,
    all: shown.items,
    home: !filtered(filter),
    choose: useCallback((patch: Partial<LibraryFilter>) => { scroll.current = 0; setFilter(now => ({ ...now, ...patch })); }, []),
    next: useCallback(() => { if (visible && !busy && more) void read(held.page + 1); }, [visible, busy, more, read, held.page]),
    again: useCallback(() => void read(1), [read]),
  };
}
/** The home list leads with what waits; page one may not hold all of it, so ask once for the rest. */
export function useWaits(api: LiveApi, project: string, library: Library) {
  const [extra, setExtra] = useState<LibraryItem[]>([]);
  const asked = useRef(0);
  const { all, counts, more, home, visible } = library;
  const want = counts.marks.waits, held = all.filter(i => i.mark === "waits").length;
  useEffect(() => { if (!more) { asked.current = 0; setExtra([]); } }, [more, project]);
  useEffect(() => {
    if (!visible || !home || !more || held >= want || asked.current === want) return;
    asked.current = want;
    void api.library(project, { mark: "waits" }).then(answer => {
      if (answer && asked.current === want) setExtra(answer.items);
    }).catch(() => { asked.current = 0; });
  }, [api, project, visible, home, more, held, want]);
  return mergeFirst(all.filter(i => i.mark === "waits"), extra.filter(i => !all.some(a => a.id === i.id)));
}
