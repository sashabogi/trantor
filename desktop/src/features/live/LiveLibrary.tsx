import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Archive, Check, ChevronLeft, ChevronRight, Hand, ListFilter, Play, Search, X } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { Select } from "../../v2/ui/Select";
import type { LiveApi } from "./api";
import { appState, countOf, groupLimit, groupOrder, hears, inAppText, NO_FILTER, oneOf, previewOf, versionsText, whenText, type LibraryFilter, type LibraryItem } from "./library";
import { LiveRing } from "./LiveRing";
import { iconOf } from "./LiveRailPreview";
import { LiveThumb, NearView, useNear } from "./LiveThumb";
import { currentVersion, dayTime, displayEntries, isActive, posterOf, quietText, type LiveItem, type LiveMark } from "./model";
import { newestFirst } from "./railGroups";
import { useSamples, type Library } from "./useLibrary";
import "./library.css";

const WAITING = 5;
const MARKS: [LiveMark | "", string][] = [["", "Any mark"], ["waits", "Waits for you"], ["approved", "Approved"], ["old", "Old"]];
const APPS: [LibraryFilter["app"], string][] = [["", "In the app or not"], ["in", "In the app"], ["out", "Not in the app"]];
type Shared = { api: LiveApi; project: string; items: LiveItem[]; wide: boolean; builds: boolean; choose: (id: string) => void };

export function MarkText({ mark }: { mark: LiveMark | null | undefined }) {
  if (!mark) return null;
  const [icon, text] = mark === "approved" ? [Check, "Approved"] as const : mark === "waits" ? [Hand, "Waits for you"] as const : [Archive, "Old"] as const;
  return <span className="live-mark" data-mark={mark}><Icon icon={icon} size={14} />{text}</span>;
}
function Thumb({ item, api, project, items }: { item: LibraryItem } & Pick<Shared, "api" | "project" | "items">) {
  const known = items.find(i => i.id === item.id), { entry, poster } = previewOf(item, known);
  return <LiveThumb api={api} project={project} id={item.id} entry={entry} poster={poster} kind={item.kind} files={item.files} />;
}
function Row({ item, waits, group, ...shared }: { item: LibraryItem; waits?: boolean; group?: boolean } & Shared) {
  const known = shared.items.find(i => i.id === item.id), { entry } = previewOf(item, known);
  const kind = group ? `${oneOf(item.group)}, ` : "", files = versionsText(item, known);
  return <li><button className="live-row" onClick={() => shared.choose(item.id)}><Thumb item={item} {...shared} />
    <span className="live-row-text"><strong>{item.title}</strong><small>{waits ? `${oneOf(item.group)}, ${files}` : `${kind}${files}, ${dayTime(item.updatedAt)}`}</small>
      {waits ? <small>{whenText(item.updatedAt)}</small> : shared.builds && item.inApp !== undefined && <small>{inAppText(item.inApp)}</small>}</span>
    {waits ? <span className="live-look">{hears(entry) ? "Listen" : "Look"}</span> : <MarkText mark={item.mark} />}</button></li>;
}
function Card({ item, group, ...shared }: { item: LibraryItem; group?: boolean } & Shared) {
  const known = shared.items.find(i => i.id === item.id);
  return <li><button className="live-tile" onClick={() => shared.choose(item.id)}><Thumb item={item} {...shared} />
    <span className="live-tile-text"><strong>{item.title}</strong><small>{group && `${oneOf(item.group)}, `}{versionsText(item, known)}, {dayTime(item.updatedAt)}</small>
      {shared.builds && item.inApp !== undefined && <small>{inAppText(item.inApp, true)}</small>}<MarkText mark={item.mark} /></span></button></li>;
}
/** Wide, a thing that waits says what changed and whether the app has it. */
function Waiting({ item, ...shared }: { item: LibraryItem } & Shared) {
  const known = shared.items.find(i => i.id === item.id), { entry } = previewOf(item, known);
  const film = entry?.type === "film";
  // A tall and a wide file share a version, and only one of them may carry the words.
  const changed = entry?.changed || known && currentVersion(known)?.changed;
  const detail = item.versions ? `, version ${item.versions}` : item.files ? `, ${versionsText(item, known)}` : "";
  return <li><button className="live-waiting" onClick={() => shared.choose(item.id)}><span className="live-waiting-picture"><Thumb item={item} {...shared} />{film && <span className="live-play-sign"><Icon icon={Play} size={16} fill="currentColor" /></span>}</span>
    <span className="live-waiting-text"><strong>{item.title}</strong><small>{oneOf(item.group)}{detail}, {dayTime(item.updatedAt)}</small>
      {changed && <span>{changed}</span>}{shared.builds && item.inApp !== undefined && <span>{appState(item.inApp, item.versions)}</span>}
      <span className="live-look" data-strong>{hears(entry) ? "Listen" : "Look"}</span></span></button></li>;
}
function Now({ api, project, items, wide, choose }: Shared) {
  const { running } = newestFirst(items);
  if (!running.length) return null;
  return <section aria-label="Now">{!wide && <h3>Now</h3>}<ul className="live-now">{running.map(item => {
    const entry = displayEntries(item).slice(-1)[0], steps = isActive(item) && item.stepTotal > 0 && item.stepNumber > 0 ? `Step ${item.stepNumber} of ${item.stepTotal}` : "";
    return <li key={item.id}><button className="live-row" onClick={() => choose(item.id)}>{wide && <b>Now</b>}<LiveThumb api={api} project={project} id={item.id} entry={entry} poster={entry && posterOf(item, entry)} kind={item.kind} />
      <span className="live-row-text"><strong>{item.title}</strong><small>{quietText(item) || item.step || "Being made"}</small></span>
      {wide && steps && <span className="live-steps">{steps}</span>}<LiveRing items={[item]} size={40} pulseScope="library"><Icon icon={iconOf(item)} size={16} /></LiveRing></button></li>;
  })}</ul></section>;
}
function Group({ name, count, more = 0, all, line, children }: { name: string; count: number; more?: number; all?: () => void; line?: boolean; children: ReactNode }) {
  return <section aria-label={name} className="live-group" data-line={line || undefined}><header><h3>{name} <span>{count}</span></h3>{all && more > 0 && <button className="live-all" aria-label={`${more} more in ${name}`} onClick={all}>{more} more <Icon icon={ChevronRight} size={14} /></button>}</header>{children}</section>;
}
function Home({ library, ...shared }: { library: Library } & Shared) {
  const { groups, marks } = library.counts;
  const few = groupLimit(groups, shared.wide), sample = useSamples(shared.api, shared.project, library, few);
  const waits = sample("waits").slice(0, WAITING);
  // What runs is under Now already. Approved and waiting things come before newer unmarked ones.
  const drawn = groups.map(group => {
    const raw = sample(group.name), running = raw.filter(i => i.state === "running").length;
    const rest = groupOrder(raw.filter(i => i.state !== "running")), things = rest.slice(0, few);
    const total = Math.max(rest.length, group.count - running);
    return { group, things, more: Math.max(0, total - things.length) };
  }).filter(g => g.things.length || library.more);
  return <><Now {...shared} />
    {marks.waits > 0 && <Group name="Waits for you" count={marks.waits} more={Math.max(0, marks.waits - waits.length)} all={() => library.choose({ mark: "waits" })}>
      <ul className={shared.wide ? "live-waits" : "live-rows"}>{waits.map(item => shared.wide ? <Waiting key={item.id} item={item} {...shared} /> : <Row key={item.id} item={item} waits {...shared} />)}</ul></Group>}
    {drawn.map(({ group, things, more }, index) => <Group key={group.name} name={group.name} count={group.count} more={more} line={!index && marks.waits > 0} all={() => library.choose({ group: group.name })}><Things things={things} {...shared} /></Group>)}</>;
}
function Things({ things, group, ...shared }: { things: LibraryItem[]; group?: boolean } & Shared) {
  return <ul className={shared.wide ? "live-tiles" : "live-rows"}>{things.map(item => shared.wide ? <Card key={item.id} item={item} group={group} {...shared} /> : <Row key={item.id} item={item} group={group} {...shared} />)}</ul>;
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
function Head({ library, project, wide, told }: { library: Library; project: string; wide: boolean; told: boolean }) {
  const [open, setOpen] = useState(false), id = useId();
  const { filter, all, more, total, home } = library, on = [filter.group, filter.mark, filter.app].filter(Boolean).length;
  const files = more ? 0 : all.reduce((sum, i) => sum + i.files, 0);
  if (wide) return <header className="live-library-head"><div><h2>Everything in {project}</h2>{home && !!total && <p>{countOf(total, "thing")}{files > 0 && `, made of ${countOf(files, "file")}`}</p>}</div><Find library={library} project={project} /><Filters library={library} told={told} /></header>;
  return <header className="live-library-head">{!home && <button className="live-back" onClick={() => library.choose(NO_FILTER)}><Icon icon={ChevronLeft} size={14} />Everything in {project}</button>}
    <Find library={library} project={project} /><button aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}><Icon icon={ListFilter} size={14} />{on ? `Filter, ${on} on` : "Filter"}</button><div id={id} hidden={!open}>{open && <Filters library={library} told={told} />}</div></header>;
}
export function LiveLibrary({ library, notice, ...shared }: { library: Library; notice?: string } & Omit<Shared, "builds">) {
  const body = useRef<HTMLDivElement>(null), { loaded, error, home, total, scroll, all } = library;
  const [builds, setBuilds] = useState(false), [told, setTold] = useState(false);
  // A project that never named a build has nothing to say about its app. The thing in a build may be on a later page.
  if (!builds && (all.some(i => i.inApp) || shared.items.some(i => i.inApp))) setBuilds(true);
  // An older hub says nothing about the app, so there is nothing to choose by either.
  if (!told && all.some(i => i.inApp !== undefined)) setTold(true);
  useLayoutEffect(() => { if (body.current) body.current.scrollTop = scroll.current; }, [loaded, library.filter]);
  const running = shared.items.some(i => i.state === "running"), empty = loaded && home && !total && !running;
  return <div className="live-library" data-wide={shared.wide || undefined}><Head library={library} project={shared.project} wide={shared.wide} told={told} />
    {error && <p role="alert" className="live-error">The hub does not answer. {all.length ? "What you see may be old." : "Check your connection."} <button onClick={library.again}>Try again</button></p>}
    <div ref={body} className="live-library-body" onScroll={e => { scroll.current = e.currentTarget.scrollTop; }}><NearView root={body}>
      {notice && <p role="status" className="live-notice">{notice}</p>}
      {empty ? <p className="live-none">Nothing here yet. What agents make in {shared.project} will appear here.</p>
        : home ? <Home key={shared.project} library={library} builds={builds} {...shared} /> : <Results library={library} builds={builds} {...shared} />}
      {!loaded && !error && <p className="live-none" role="status">Loading…</p>}</NearView></div></div>;
}
