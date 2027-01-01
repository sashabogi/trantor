import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Archive, Check, ChevronDown, ChevronLeft, ChevronRight, Hand, ListFilter, Play, Search, Sparkles, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { Select } from "../../v2/ui/Select";
import type { LiveApi } from "./api";
import { appState, byChanged, countOf, hears, inAppText, newestOf, NO_FILTER, oneOf, previewOf, versionsText, whenText, type LibraryFilter, type LibraryItem, type TidyPreview } from "./library";
import { LiveThumb, NearView, useNear } from "./LiveThumb";
import { DoneFooter, DoneShelf, TidyUpView } from "./LiveTidyViews";
import { currentVersion, dayTime, type LiveEntry, type LiveItem, type LiveMark } from "./model";
import { useWaits, type Library } from "./useLibrary";
import "./library.css";

const WAITING = 5, NOW_FIRST = 12, EARLIER_MS = 2 * 24 * 60 * 60_000;
const MARKS: [LiveMark | "", string][] = [["", "Any mark"], ["waits", "Waits for you"], ["approved", "Approved"], ["old", "Old"]];
const APPS: [LibraryFilter["app"], string][] = [["", "In the app or not"], ["in", "In the app"], ["out", "Not in the app"]];
type Shared = {
  api: LiveApi; project: string; items: LiveItem[]; wide: boolean; builds: boolean;
  choose: (id: string, itemProject?: string, fromDone?: boolean) => void;
  onPutAway?: (item: LibraryItem) => void;
};

export function MarkText({ mark }: { mark: LiveMark | null | undefined }) {
  if (!mark) return null;
  const [icon, text] = mark === "approved" ? [Check, "Approved"] as const : mark === "waits" ? [Hand, "Waits for you"] as const : [Archive, "Old"] as const;
  return <span className="live-mark" data-mark={mark}><Icon icon={icon} size={14} />{text}</span>;
}
function Thumb({ item, api, project, items, entry, poster }: { item: LibraryItem; entry?: LiveEntry | null; poster?: LiveEntry | null } & Pick<Shared, "api" | "project" | "items">) {
  const known = items.find(i => i.id === item.id), shown = entry !== undefined ? { entry, poster: poster ?? null } : previewOf(item, known);
  return <LiveThumb api={api} project={project} id={item.id} entry={shown.entry} poster={shown.poster} kind={item.kind} files={item.files} />;
}
function Row({ item, waits, group, fresh, ...shared }: { item: LibraryItem; waits?: boolean; group?: boolean; fresh?: boolean } & Shared) {
  const known = shared.items.find(i => i.id === item.id);
  const newest = fresh ? newestOf(item, known) : { ...previewOf(item, known), last: null }, { entry } = newest;
  const kind = group ? `${oneOf(item.group)}, ` : "", files = versionsText(item, known);
  const line = fresh ? `${oneOf(item.group)}, ${newest.last ?? files}, ${dayTime(item.updatedAt)}` : `${kind}${files}, ${dayTime(item.updatedAt)}`;
  const showPutAway = Boolean(shared.onPutAway && (item.state !== "running" || item.mark === "waits") && !item.putAway);
  const showReason = Boolean((waits || item.mark === "waits") && item.waitReason);
  return <li className={showPutAway ? "live-row-wrap" : undefined}><button className="live-row" onClick={() => shared.choose(item.id)}><Thumb item={item} {...shared} entry={fresh ? newest.entry : undefined} poster={fresh ? newest.poster : undefined} />
    <span className="live-row-text"><strong>{item.title}</strong><small>{waits ? `${oneOf(item.group)}, ${files}` : line}</small>
      {showReason && <small className="live-row-reason" title={item.waitReason}>{item.waitReason}</small>}
      {waits ? <small>{whenText(item.updatedAt)}</small> : shared.builds && item.inApp !== undefined && <small>{inAppText(item.inApp)}</small>}</span>
    {waits ? <span className="live-look">{hears(entry) ? "Listen" : "Look"}</span> : <MarkText mark={item.mark} />}</button>
    {showPutAway && <button className="live-row-put-away" aria-label={`Put away ${item.title}`} title="Put away" onClick={e => { e.stopPropagation(); shared.onPutAway?.(item); }}><Icon icon={Archive} size={14} /> Put away</button>}</li>;
}
function Card({ item, group, fresh, ...shared }: { item: LibraryItem; group?: boolean; fresh?: boolean } & Shared) {
  const known = shared.items.find(i => i.id === item.id);
  const newest = fresh ? newestOf(item, known) : { ...previewOf(item, known), last: null };
  const files = versionsText(item, known);
  const line = fresh ? `${oneOf(item.group)}, ${newest.last ?? files}, ${dayTime(item.updatedAt)}` : `${group ? `${oneOf(item.group)}, ` : ""}${files}, ${dayTime(item.updatedAt)}`;
  const showPutAway = Boolean(shared.onPutAway && (item.state !== "running" || item.mark === "waits") && !item.putAway);
  return <li className={showPutAway ? "live-tile-wrap" : undefined}><button className="live-tile" onClick={() => shared.choose(item.id)}><Thumb item={item} {...shared} entry={fresh ? newest.entry : undefined} poster={fresh ? newest.poster : undefined} />
    <span className="live-tile-text"><strong>{item.title}</strong><small>{line}</small>
      {item.mark === "waits" && item.waitReason && <small className="live-row-reason" title={item.waitReason}>{item.waitReason}</small>}
      {shared.builds && item.inApp !== undefined && <small>{inAppText(item.inApp, true)}</small>}<MarkText mark={item.mark} /></span></button>
    {showPutAway && <button className="live-row-put-away" aria-label={`Put away ${item.title}`} title="Put away" onClick={e => { e.stopPropagation(); shared.onPutAway?.(item); }}><Icon icon={Archive} size={14} /> Put away</button>}</li>;
}
/** Wide, a thing that waits says what changed and whether the app has it. */
function Waiting({ item, ...shared }: { item: LibraryItem } & Shared) {
  const known = shared.items.find(i => i.id === item.id), { entry } = previewOf(item, known);
  const film = entry?.type === "film";
  // A tall and a wide file share a version, and only one of them may carry the words.
  const changed = entry?.changed || known && currentVersion(known)?.changed;
  const detail = item.versions ? `, version ${item.versions}` : item.files ? `, ${versionsText(item, known)}` : "";
  const showPutAway = Boolean(shared.onPutAway && !item.putAway);
  return <li className={showPutAway ? "live-row-wrap" : undefined}><button className="live-waiting" onClick={() => shared.choose(item.id)}><span className="live-waiting-picture"><Thumb item={item} {...shared} />{film && <span className="live-play-sign"><Icon icon={Play} size={16} fill="currentColor" /></span>}</span>
    <span className="live-waiting-text"><strong>{item.title}</strong><small>{oneOf(item.group)}{detail}, {dayTime(item.updatedAt)}</small>
      {item.waitReason && <small className="live-row-reason" title={item.waitReason}>{item.waitReason}</small>}
      {changed && <span>{changed}</span>}{shared.builds && item.inApp !== undefined && <span>{appState(item.inApp, item.versions)}</span>}
      <span className="live-look" data-strong>{hears(entry) ? "Listen" : "Look"}</span></span></button>
    {showPutAway && <button className="live-row-put-away" aria-label={`Put away ${item.title}`} title="Put away" onClick={e => { e.stopPropagation(); shared.onPutAway?.(item); }}><Icon icon={Archive} size={14} /> Put away</button>}</li>;
}
function Group({ name, count, more = 0, all, extra, line, children }: { name: string; count: number; more?: number; all?: () => void; extra?: ReactNode; line?: boolean; children: ReactNode }) {
  return <section aria-label={name} className="live-group" data-line={line || undefined}><header><h3>{name} <span>{count}</span></h3>{extra}{all && more > 0 && <button className="live-all" aria-label={`${more} more in ${name}`} onClick={all}>{more} more <Icon icon={ChevronRight} size={14} /></button>}</header>{children}</section>;
}
/** Decided or quiet things, folded to one line until the person opens them; newest first when open. */
function Folded({ name, things, open, onOpen, ...shared }: { name: string; things: LibraryItem[]; open: boolean; onOpen: () => void } & Shared) {
  return <Group name={name} count={things.length} line extra={<button className="live-all" aria-expanded={open} aria-label={`${open ? "Fold" : "Open"} ${name}`} onClick={onOpen}>{open ? "Fold" : "Open"} <Icon icon={open ? ChevronDown : ChevronRight} size={14} /></button>}>
    {open && <Things things={things} fresh {...shared} />}</Group>;
}
function Home({ library, tidySupported, ...shared }: { library: Library; tidySupported: boolean } & Shared) {
  const waiting = useWaits(shared.api, shared.project, library);
  const activeOnly = (list: LibraryItem[]) => tidySupported ? list.filter(i => !i.putAway) : list;
  const waitingShown = activeOnly(waiting).slice(0, WAITING);
  const waitsCount = library.counts.marks.waits;
  // One list under what waits: the thing that changed last comes first, whatever its kind or state.
  // Decided things are not in it; approved ones belong to Done below.
  const rest = byChanged(activeOnly(library.all).filter(i => i.mark !== "waits" && i.mark !== "approved"));
  const quietLine = Date.now() - EARLIER_MS;
  const current = rest.filter(i => i.updatedAt > quietLine);
  const stale = rest.filter(i => i.updatedAt <= quietLine);
  const [moreOpen, setMoreOpen] = useState(false), [earlierOpen, setEarlierOpen] = useState(false);
  const shown = moreOpen ? current : current.slice(0, NOW_FIRST);
  return <>
    {waitsCount > 0 && <Group name="Waits for you" count={waitsCount} more={Math.max(0, waitsCount - waitingShown.length)} all={() => library.choose({ mark: "waits" })}>
      <ul className={shared.wide ? "live-waits" : "live-rows"}>{waitingShown.map(item => shared.wide ? <Waiting key={item.id} item={item} {...shared} /> : <Row key={item.id} item={item} waits {...shared} />)}</ul></Group>}
    {!!current.length && <Group name="Now" count={current.length} line={waitsCount > 0}>
      <Things things={shown} fresh {...shared} />
      {!moreOpen && current.length > NOW_FIRST && <button className="live-all" aria-label="Show more" onClick={() => setMoreOpen(true)}>Show more <Icon icon={ChevronRight} size={14} /></button>}
      {library.more && <Further library={library} />}</Group>}
    {!!stale.length && <Folded {...shared} name="Earlier" things={stale} open={earlierOpen} onOpen={() => setEarlierOpen(!earlierOpen)} />}</>;
}
function Things({ things, group, fresh, ...shared }: { things: LibraryItem[]; group?: boolean; fresh?: boolean } & Shared) {
  return <ul className={shared.wide ? "live-tiles" : "live-rows"}>{things.map(item => shared.wide ? <Card key={item.id} item={item} group={group} fresh={fresh} {...shared} /> : <Row key={item.id} item={item} group={group} fresh={fresh} {...shared} />)}</ul>;
}
/** Asks for the next page as long as the end of the list is near. Only there while something is left to ask for. */
function Further({ library }: { library: Library }) {
  const { node, near } = useNear<HTMLParagraphElement>();
  const { busy, error, more, next } = library;
  useEffect(() => { if (near && more && !busy && !error) next(); }, [near, more, busy, error, next]);
  return <p ref={node} className="live-further" role="status">{error ? "" : "Loading more…"}</p>;
}
function Results({ library, ...shared }: { library: Library } & Shared) {
  const { filter, all: things, more, loaded, total } = library, q = filter.q.trim();
  const name = filter.group || (filter.mark ? MARKS.find(m => m[0] === filter.mark)![1] : filter.app ? APPS.find(a => a[0] === filter.app)![1] : q ? "Found" : "All");
  if (!things.length && loaded && !more) return <div className="live-none" role="status"><p>{q ? `Nothing found for “${q}”. Try another word.` : "Nothing here with this filter. Try another one."}</p><button onClick={() => library.choose(NO_FILTER)}>Show everything</button></div>;
  return <section aria-label={name}><header className="live-results"><h3>{name} <span role="status">{loaded ? total : ""}</span></h3></header>
    <Things things={things} group={!filter.group} {...shared} />{more && <Further library={library} />}</section>;
}
function Filters({ library, told }: { library: Library; told: boolean }) {
  const { filter, choose, counts } = library, whole = counts.groups.reduce((sum, g) => sum + g.count, 0);
  return <div className="live-filters"><div role="group" aria-label="Group">
    <button aria-pressed={!filter.group} onClick={() => choose({ group: "" })}>All <small>{whole}</small></button>
    {counts.groups.map(group => <button key={group.name} aria-pressed={filter.group === group.name} onClick={() => choose({ group: group.name })}>{group.name} <small>{group.count}</small></button>)}</div>
    <Select aria-label="Mark" value={filter.mark} onChange={e => choose({ mark: MARKS.find(m => m[0] === e.target.value)?.[0] ?? "" })}>{MARKS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</Select>
    {told && <Select aria-label="In the app" value={filter.app} onChange={e => choose({ app: APPS.find(a => a[0] === e.target.value)?.[0] ?? "" })}>{APPS.map(([value, text]) => <option key={value} value={value}>{text}</option>)}</Select>}</div>;
}
function Find({ library, project }: { library: Library; project: string }) {
  const q = library.filter.q;
  return <div className="live-find" role="search"><Icon icon={Search} size={16} /><input aria-label={`Find in ${project}`} placeholder={`Find in ${project}`} value={q} onChange={e => library.choose({ q: e.target.value })}
    onKeyDown={e => { if (e.key === "Escape" && q) { e.preventDefault(); e.stopPropagation(); library.choose({ q: "" }); } }} />{q && <button className="live-quiet" aria-label="Clear the search" onClick={() => library.choose({ q: "" })}><Icon icon={X} size={14} /></button>}</div>;
}
function Head({ library, project, wide, told, tidyCount, onOpenTidy }: { library: Library; project: string; wide: boolean; told: boolean; tidyCount: number; onOpenTidy?: () => void }) {
  const [open, setOpen] = useState(false), id = useId();
  const { filter, all, more, total, home } = library, on = [filter.group, filter.mark, filter.app].filter(Boolean).length;
  const files = more ? 0 : all.reduce((sum, i) => sum + i.files, 0);
  const tidyBtn = tidyCount > 0 && onOpenTidy ? <button className="live-tidy-btn" aria-label={`Tidy up ${tidyCount}`} onClick={onOpenTidy}><Icon icon={Sparkles} size={14} /> Tidy up <span className="live-tidy-badge">{tidyCount}</span></button> : null;
  if (wide) return <header className="live-library-head"><div><h2>Everything in {project}</h2>{home && !!total && <p>{countOf(total, "thing")}{files > 0 && `, made of ${countOf(files, "file")}`}</p>}</div><Find library={library} project={project} />{tidyBtn}<Filters library={library} told={told} /></header>;
  return <header className="live-library-head">{!home && <button className="live-back" onClick={() => library.choose(NO_FILTER)}><Icon icon={ChevronLeft} size={14} />Everything in {project}</button>}
    <Find library={library} project={project} />{tidyBtn}<button aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}><Icon icon={ListFilter} size={14} />{on ? `Filter, ${on} on` : "Filter"}</button><div id={id} hidden={!open}>{open && <Filters library={library} told={told} />}</div></header>;
}
export function LiveLibrary({ library, notice, subview: controlledSubview, onSubview, undo: controlledUndo, onUndoChange, ...shared }: {
  library: Library; notice?: string;
  subview?: "list" | "done" | "tidy";
  onSubview?: (next: "list" | "done" | "tidy") => void;
  undo?: { batchId: string; count: number } | null;
  onUndoChange?: (next: { batchId: string; count: number } | null) => void;
} & Omit<Shared, "builds" | "onPutAway">) {
  const body = useRef<HTMLDivElement>(null), { loaded, error, home, total, scroll, all } = library;
  const [builds, setBuilds] = useState(false), [told, setTold] = useState(false);
  const [localSubview, setLocalSubview] = useState<"list" | "done" | "tidy">("list");
  const subview = controlledSubview ?? localSubview;
  const setSubview = onSubview ?? setLocalSubview;
  const [tidyPreview, setTidyPreview] = useState<TidyPreview | null>(null);
  const [doneTotal, setDoneTotal] = useState<number | null>(null);
  const [doneHasNew, setDoneHasNew] = useState(false);
  const [localUndo, setLocalUndo] = useState<{ batchId: string; count: number } | null>(null);
  const undo = controlledUndo !== undefined ? controlledUndo : localUndo;
  const setUndo = onUndoChange ?? setLocalUndo;
  const [actionError, setActionError] = useState("");
  const tidySupported = library.counts.putAway !== undefined;

  const refreshTidy = useCallback(() => {
    if (!tidySupported) return;
    void shared.api.tidyPreview().then(res => { if (res) setTidyPreview(res); }).catch(() => {});
    void shared.api.done().then(res => {
      if (res) {
        setDoneTotal(res.total);
        setDoneHasNew(res.hasNew !== undefined ? res.hasNew : res.items.some(i => ((i.newSinceApproval ?? 0) > 0 || (i.newSincePutAway ?? 0) > 0) && !i.seen));
      }
    }).catch(() => {});
  }, [shared.api, tidySupported]);

  useEffect(() => {
    if (!tidySupported) return;
    refreshTidy();
  }, [tidySupported, refreshTidy, all, shared.items]);

  const handlePutAway = useCallback(async (item: LibraryItem) => {
    setActionError("");
    try {
      await shared.api.putAway(shared.project, item.id, "put_away");
      library.again();
      refreshTidy();
    } catch (e) { setActionError(e instanceof Error ? e.message : "Could not put this away."); }
  }, [shared.api, shared.project, library, refreshTidy]);

  const handleUndo = useCallback(async () => {
    if (!undo) return;
    setActionError("");
    try {
      await shared.api.tidyUndo(undo.batchId);
      setUndo(null);
      library.again();
      refreshTidy();
    } catch (e) { setActionError(e instanceof Error ? e.message : "Could not undo."); }
  }, [undo, setUndo, shared.api, library, refreshTidy]);

  // A project that never named a build has nothing to say about its app. The thing in a build may be on a later page.
  if (!builds && (all.some(i => i.inApp) || shared.items.some(i => i.inApp))) setBuilds(true);
  // An older hub says nothing about the app, so there is nothing to choose by either.
  if (!told && all.some(i => i.inApp !== undefined)) setTold(true);
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = scroll.current; }, [loaded, library.filter]);
  // Back from a thing the library is new again: give it the scroll the list had before.
  const mounted = useRef(false);
  useLayoutEffect(() => { if (!mounted.current) { mounted.current = true; if (body.current) body.current.scrollTop = scroll.current; } });

  // Decided is decided (#19385): approved things that were never put away stand in Done, counted there.
  const activeOnly = (list: LibraryItem[]) => tidySupported ? list.filter(i => !i.putAway) : list;
  const decided = [...activeOnly(all).filter(i => i.mark === "approved")].sort((a, b) => (b.markAt ?? b.updatedAt) - (a.markAt ?? a.updatedAt));
  const shelfCount = (doneTotal ?? (library.counts.putAway ?? 0)) + decided.length;

  if (tidySupported && subview === "done") {
    return <DoneShelf api={shared.api} project={shared.project} decided={decided} onBack={() => { setSubview("list"); library.again(); refreshTidy(); }}
      onOpen={item => shared.choose(item.id, item.project, true)} onOpenDecided={item => shared.choose(item.id, undefined, true)} onChanged={() => { library.again(); refreshTidy(); }} />;
  }
  if (tidySupported && subview === "tidy" && tidyPreview) {
    return <TidyUpView api={shared.api} preview={tidyPreview} onBack={() => setSubview("list")}
      onApplied={batch => { setUndo(batch.count > 0 ? batch : null); setSubview("list"); library.again(); refreshTidy(); }} />;
  }

  const running = shared.items.some(i => i.state === "running" && !i.putAway);
  const activeCount = total;
  const empty = loaded && home && !activeCount && !running;

  return <div className="live-library" data-wide={shared.wide || undefined}>
    <Head library={library} project={shared.project} wide={shared.wide} told={told}
      tidyCount={tidySupported ? (tidyPreview?.total ?? 0) : 0}
      onOpenTidy={tidySupported ? () => setSubview("tidy") : undefined} />
    {(error || actionError) && <p role="alert" className="live-error">{actionError || `The hub does not answer. ${all.length ? "What you see may be old." : "Check your connection."}`} {error && <button onClick={library.again}>Try again</button>}</p>}
    <div ref={body} className="live-library-body" onScroll={e => { scroll.current = e.currentTarget.scrollTop; }}><NearView root={body}>
      {notice && <p role="status" className="live-notice">{notice}</p>}
      {empty ? <p className="live-none">{shelfCount > 0 ? "All tidy. Everything finished is in Done below." : `Nothing here yet. What agents make in ${shared.project} will appear here.`}</p>
        : home ? <Home key={shared.project} library={library} tidySupported={tidySupported} builds={builds} onPutAway={tidySupported ? handlePutAway : undefined} {...shared} />
          : <Results library={library} builds={builds} onPutAway={tidySupported ? handlePutAway : undefined} {...shared} />}
      {!loaded && !error && <p className="live-none" role="status">Loading…</p>}</NearView></div>
    {tidySupported && (shelfCount > 0 || undo) && <DoneFooter count={shelfCount} hasNew={doneHasNew} undo={undo} onOpenDone={() => setSubview("done")} onUndo={() => void handleUndo()} />}
  </div>;
}
