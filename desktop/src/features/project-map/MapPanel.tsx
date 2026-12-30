import type { ReactNode } from "react";
import { ArrowRight, ChevronRight } from "lucide-react";
import { Button } from "../../v2/ui/Button";
import { Icon } from "../../v2/ui/Icon";
import { FileRow } from "./MapFiles";
import { KindSign } from "./MapCard";
import { changesIn, changeText, changeTitle, counted, KIND_ONE, languageText, linkText, missingIn, neighbours, NO_SUMMARY, trail, type Joined, type MapChange, type MapIndex } from "./model";

const FEW = 6;
export function dayText(at: string): string {
  // A day without a time is that day here, not midnight in London: west of it that is the evening before.
  const day = new Date(/^\d{4}-\d\d-\d\d$/.test(at) ? `${at}T00:00` : at);
  return Number.isNaN(day.getTime()) ? "" : new Intl.DateTimeFormat("en-US", { weekday: "short", month: "short", day: "numeric" }).format(day);
}
function Part({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return <section><h3>{title}{count !== undefined && <span>{count}</span>}</h3>{children}</section>;
}
function Fact({ value, one, many }: { value: number | null; one: string; many?: string }) {
  if (!value) return null;
  const [number, ...word] = counted(value, one, many).split(" ");
  return <div><strong>{number}</strong><small>{word.join(" ")}</small></div>;
}
function Missing({ index, id }: { index: MapIndex; id: string | null }) {
  const rows = missingIn(index, id);
  return rows.length ? <Part title="Not known yet"><ul className="pmap-missing">{rows.map(m => { const part = id === null && m.part !== null ? index.part.get(m.part) : undefined; return <li key={`${m.part} ${m.why}`}>{part && <strong>{part.name}: </strong>}{m.why}</li>; })}</ul></Part> : null;
}
function Change({ change }: { change: MapChange }) {
  return <li className="pmap-change"><p className="pmap-change-head"><strong>{changeTitle(change)}</strong><small>{dayText(change.at)}</small></p><p>{changeText(change)}</p></li>;
}
function Neighbours({ index, title, links, passive, none, go }: { index: MapIndex; title: string; links: Joined[]; passive?: boolean; none: string; go: (id: string) => void }) {
  const row = (link: Joined) => {
    const part = index.part.get(passive ? link.from : link.to);
    return part && <li key={part.id}><button type="button" className="pmap-next" onClick={() => go(part.id)}><KindSign kind={part.kind} />
      <span><strong>{part.name}</strong><small>{linkText(link, !passive)}</small></span><Icon icon={ChevronRight} size={14} /></button></li>;
  };
  return <Part title={title} count={links.length}>{links.length ? <ul>{links.slice(0, FEW).map(row)}</ul> : <p className="pmap-none">{none}</p>}
    {links.length > FEW && <details className="pmap-further"><summary>{links.length - FEW} more</summary><ul>{links.slice(FEW).map(row)}</ul></details>}</Part>;
}

/** The engine's line about files the plan was asked for and gave no usable text; without new commits no other button would try them. */
const FAILED = /Update tries (?:it|them) again/;
export function ProjectPanel({ index, retry, children }: { index: MapIndex; retry?: () => void; children: ReactNode }) {
  const { stats, parts } = index.map, own = parts.filter(p => p.kind !== "outside"), bare = own.filter(p => !p.summary).length, left = bare > 0 || index.map.missing.some(m => FAILED.test(m.why));
  return <aside className="pmap-panel" data-foot aria-label="About the project"><div>
    <div className="pmap-facts"><Fact value={stats.files} one="file" /><Fact value={stats.lines} one="line of code" many="lines of code" /><Fact value={stats.routes} one="request it answers" many="requests it answers" /></div>
    <p className="pmap-hint">Pick a part to see what it is, what it uses and who uses it.</p>
    <Missing index={index} id={null} />
    {retry && left && bare < own.length && <Button onClick={retry}>Try the missing ones again</Button>}</div>
    {children}
  </aside>;
}

export function PartPanel({ index, id, opened, go, open, openFile, children }: {
  index: MapIndex; id: string; opened: boolean; go: (id: string) => void; open: (id: string) => void; openFile: (path: string) => void; children: ReactNode;
}) {
  const part = index.part.get(id);
  if (!part) return null;
  const { uses, usedBy } = neighbours(index, id), changes = changesIn(index, id), inner = index.children.get(id)?.length ?? 0, files = index.filesOf.get(id)?.length ?? 0;
  const touched = [...new Set(changes.flatMap(c => c.files))].flatMap(path => { const f = index.file.get(path); return f && trail(index, f.part).some(p => p.id === id) ? [f] : []; });
  const words = languageText(part.languages);
  return <aside className="pmap-panel" data-foot aria-label={`About ${part.name}`}><div>
    <header><p><KindSign kind={part.kind} />{KIND_ONE[part.kind]}</p>{!opened && <><h2>{part.name}</h2><p>{part.summary || NO_SUMMARY}</p></>}
      {!opened && inner + files > 0 && <Button variant="primary" icon={<Icon icon={ArrowRight} size={14} />} onClick={() => open(id)}>{inner ? `Open its ${counted(inner, "part")}` : `Open its ${counted(files, "file")}`}</Button>}</header>
    {Boolean(part.files || part.lines) && part.kind !== "outside" && <div className="pmap-facts"><Fact value={part.files} one="file" /><Fact value={part.lines} one="line of code" many="lines of code" /></div>}
    {words && <p className="pmap-hint">{words}.</p>}
    <Neighbours index={index} title="Uses" links={uses} none={part.kind === "outside" ? "It stands outside this project." : "No other part of this project."} go={go} />
    <Neighbours index={index} title="Used by" links={usedBy} passive none="No other part that was found." go={go} />
    <Part title="What changed" count={changes.length}>{changes.length ? <ul>{changes.map(c => <Change key={c.title + c.at} change={c} />)}</ul> : <p className="pmap-none">Nothing in the last days.</p>}
      {touched.length > 0 && <details className="pmap-further"><summary>{counted(touched.length, "changed file")}</summary>{touched.map(f => <FileRow key={f.path} file={f} open={openFile} />)}</details>}</Part>
    <Missing index={index} id={id} /></div>
    {children}
  </aside>;
}
