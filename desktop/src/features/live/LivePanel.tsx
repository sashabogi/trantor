import { Icon } from "../../v2/ui/Icon";
import { LivePage } from "./LivePage";
import { useEffect, useState, type ReactNode } from "react";
import { Eye, Globe, X, Check, CircleAlert, LoaderCircle, ChevronLeft, Clock } from "lucide-react";
import type { LiveApi } from "./api";
import { LiveFiles } from "./files";
import { LiveOpenable, OpenFilm, useLarge } from "./LiveLarge";
import { LiveFilesContext, LivePicture } from "./LiveAsset";
import { displayEntries, duration, isActive, makerOf, quietText, timeOf, type LiveEntry, type LiveItem } from "./model";
import { LiveMedia } from "./LiveMedia";
import { LiveStop } from "./LiveStop";
import { newestFirst } from "./railGroups";
import type { SideArea } from "./useLiveWorkspace";
import { useDocumentVisible } from "./useLiveWorkspace";
import "./live.css";
export type LiveActions = { send: (text: string) => Promise<void>; draft: (item: LiveItem, entry?: LiveEntry) => Promise<void> };
export function SideSwitch({ view, placement, onView, onPlacement, onClose }: Pick<SideArea, "view" | "placement"> & { onView: (view: SideArea["view"]) => void; onPlacement: (placement: SideArea["placement"]) => void; onClose: () => void }) {
  return <header className="live-toolbar"><div role="group" aria-label="Side area" className="live-segment"><button aria-pressed={view === "live"} onClick={() => onView("live")}><Icon icon={Eye} size={14} />Live</button><button aria-pressed={view === "browser"} onClick={() => onView("browser")}><Icon icon={Globe} size={14} />Browser</button></div><span className="live-grow" />
    <button aria-label={`Side ${view === "live" ? "Live" : "browser"}`} aria-pressed={placement === "side"} onClick={() => onPlacement("side")}>Side</button><button aria-label={`Wide ${view === "live" ? "Live" : "browser"}`} aria-pressed={placement === "wide"} onClick={() => onPlacement("wide")}>Wide</button><button aria-label={view === "live" ? "Close Live" : "Close browser"} className="live-quiet" onClick={onClose}><Icon icon={X} size={14} /></button></header>;
}
export function LivePanel({ items, api, area, change, close, browser, actions }: { items: LiveItem[]; api: LiveApi; area: SideArea; change: (patch: Partial<SideArea>) => void; close: () => void; browser?: ReactNode; actions: LiveActions }) {
  const [scope, setScope] = useState<{ api: LiveApi; files: LiveFiles } | null>(null);
  useEffect(() => { const files = new LiveFiles(api.file); setScope({ api, files }); return () => files.dispose(); }, [api]);
  const files = scope?.api === api ? scope.files : null;
  const item = items.find(i => i.id === area.selected) ?? (items.length === 1 ? items[0] : undefined);
  const visible = useDocumentVisible();
  const [seenError, setSeenError] = useState("");
  const [retry, setRetry] = useState(0);
  const ended = item && item.state !== "running" && !item.seen ? item : undefined;
  useEffect(() => {
    if (!ended || !visible || !area.open || area.view !== "live") return;
    let alive = true;
    setSeenError("");
    void api.seen(ended.project, ended.id, ended.rev).then(result => {
      if (alive && result === null && !area.dismissed.includes(ended.id)) change({ dismissed: [...area.dismissed, ended.id].slice(-500) });
    }).catch(() => { if (alive) setSeenError("Live could not save that you looked."); });
    return () => { alive = false; };
  }, [api, ended?.project, ended?.id, ended?.rev, visible, area.open, area.view, retry]);
  return <LiveFilesContext.Provider value={files}><section className={`live-panel ${area.placement === "wide" ? "live-wide" : ""}`} aria-label="Live">
    <SideSwitch view="live" placement={area.placement} onView={view => change({ view })} onPlacement={placement => change({ placement })} onClose={close} />
    {seenError && <p role="alert" className="live-error">{seenError} <button onClick={() => setRetry(v => v + 1)}>Try again</button></p>}
    {item ? <LiveDetail onCompare={() => change({ placement: "wide" })} key={item.id} item={item} api={api} actions={actions} browser={browser} back={items.length > 1 ? () => change({ selected: undefined }) : undefined} /> : <LiveOverview items={items} choose={selected => change({ selected })} />}
  </section></LiveFilesContext.Provider>;
}
function LiveOverview({ items, choose }: { items: LiveItem[]; choose: (id: string) => void }) {
  const { running, finished: ended } = newestFirst(items);
  const active = running.filter(isActive), quiet = running.filter(i => !isActive(i));
  const cards = (rows: LiveItem[]) => <div className="live-grid">{rows.map(item => <button className="live-card" key={item.id} onClick={() => choose(item.id)}><LivePicture item={item} entry={displayEntries(item).slice(-1)[0]} /><div><strong>{item.title}</strong><p><Icon icon={isActive(item) ? LoaderCircle : Clock} size={12} /> {quietText(item) || item.step}</p><Progress item={item} /><small>{makerOf(item.by)} · {item.place}<span>{item.costText || item.leftText}</span></small></div></button>)}</div>;
  return <div className="live-overview"><header className="live-heading"><h2>{active.length ? `${active.length} ${active.length === 1 ? "thing" : "things"} being made` : "Live"}</h2><p>See what agents are making while they make it.</p></header>
    {!items.length && <p className="live-empty">Nothing being made here yet. What agents share will appear here.</p>}
    {cards(active)}
    {!!quiet.length && <><h3>Quiet</h3>{cards(quiet)}</>}
    {!!ended.length && <><h3>Finished</h3><div className="live-finished">{ended.map(item => <button key={item.id} onClick={() => choose(item.id)}><LivePicture item={item} entry={displayEntries(item).slice(-1)[0]} /><span>{item.title}<small><Icon icon={item.state === "done" ? Check : CircleAlert} size={12} /> {timeOf(item.endedAt || item.updatedAt)}</small></span></button>)}</div></>}
  </div>;
}
export function Progress({ item }: { item: LiveItem }) {
  return item.progress !== null && item.state === "running" ? <div className="live-progress" data-quiet={!isActive(item) || undefined}><progress value={item.progress} max="1" aria-label="Progress" /><span>{Math.round(item.progress * 100)}%</span></div> : null;
}
export function LiveHeading({ item, back }: { item: LiveItem; back?: () => void }) {
  return <header className="live-heading">{back && <button className="live-quiet" onClick={back}><Icon icon={ChevronLeft} size={12} /> Everything being made</button>}<div className="live-title"><h2>{item.title}</h2><small>{makerOf(item.by)} <span>{item.place}</span></small></div>
    <div className="live-step"><span data-state={item.state} data-quiet={!!quietText(item) || undefined}><Icon icon={item.state === "done" ? Check : item.state === "stopped" ? CircleAlert : isActive(item) ? LoaderCircle : Clock} size={14} /></span>{item.state === "done" ? `Finished at ${timeOf(item.endedAt || item.updatedAt)}` : item.state === "stopped" ? `Stopped at ${timeOf(item.endedAt || item.updatedAt)}` : quietText(item) || item.step}{!!item.stepTotal && item.stepNumber > 0 && item.state !== "done" && !quietText(item) && <small>Step {item.stepNumber} of {item.stepTotal}</small>}</div></header>;
}
export function LiveHistory({ item, selected, choose }: { item: LiveItem; selected?: LiveEntry; choose: (id: string | null) => void }) {
  const entries = displayEntries(item);
  return <div className="live-history" role="group" aria-label="Earlier states">{entries.map((entry, index) => <button key={entry.id} aria-pressed={entry.id === selected?.id} onClick={() => choose(index === entries.length - 1 ? null : entry.id)}><span className="live-thumb"><LivePicture item={item} entry={entry} /></span><span>{entry.title}</span><small>{index === entries.length - 1 && isActive(item) ? "now" : timeOf(entry.at)}</small></button>)}{item.kind === "model" && item.state === "running" && item.stepNumber < item.stepTotal && <div className="live-next"><span className="live-thumb">Next</span><span>Next step</span><small>Not shared yet</small></div>}</div>;
}
function Facts({ item }: { item: LiveItem }) {
  const facts = [[item.state === "running" ? "Time so far" : "Total time", duration(item)], [item.state === "running" ? "Cost so far" : "Total cost", item.costText]];
  if (item.kind === "job") facts.unshift(["Machine", item.machine]);
  if (item.leftText && item.state === "running") facts.splice(item.kind === "job" ? 2 : facts.length, 0, ["Still to go", item.leftText]);
  if (item.state === "running" && item.kind !== "job") facts.push(["Last change", timeOf(item.updatedAt)]);
  if (item.savedIn) facts.push(["Saved in", item.savedIn]);
  return <dl className="live-facts">{facts.filter(([, value]) => value).map(([name, value]) => <div key={name} data-fact={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}
function PlainLog({ item, api }: { item: LiveItem; api: LiveApi }) {
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState(item.log);
  useEffect(() => { let alive = true; if (open) void api.item(item.project, item.id).then(result => { if (alive && result) setLog(result.log); }).catch(() => { if (alive) setLog(["The log could not be loaded."]); }); return () => { alive = false; }; }, [open, item.id, item.project, item.rev, api]);
  return <details className="live-log" open={open} onToggle={e => setOpen(e.currentTarget.open)}><summary>Plain log</summary><pre>{log.join("\n") || "No lines yet."}</pre></details>;
}
function LiveDetail({ item, api, actions, browser, back, onCompare }: { onCompare: () => void; item: LiveItem; api: LiveApi; actions: LiveActions; browser?: ReactNode; back?: () => void }) {
  const entries = displayEntries(item);
  const [picked, setPicked] = useState<string | null>(null);
  const selected = entries.find(e => e.id === picked) ?? entries[entries.length - 1];
  const large = useLarge(item, item.kind === "media" ? [] : entries);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // An answer about a result is a look at it. The answer itself has gone out, so a failure here stays quiet and the item stays unseen.
  const look = () => { if (item.state !== "running" && !item.seen) void api.seen(item.project, item.id, item.rev).catch(() => {}); };
  const run = async (action: () => Promise<void>) => { setBusy(true); setError(""); try { await action(); } catch (e) { setError(String(e instanceof Error ? e.message : e)); } finally { setBusy(false); } };
  const footer = (extra: ReactNode) => <footer className="live-footer"><span className="live-grow">{item.state === "running" ? "Not going the right way?" : item.state === "stopped" ? "Your saved work stays here." : "Finished work stays here."}</span>
      {item.kind === "job" && item.state === "running" && <LiveStop project={item.project} disabled={busy} stop={() => void run(() => actions.send(`Please stop: ${item.title}`))} />}
      <button disabled={busy} onClick={() => void run(async () => { await actions.draft(item, selected); look(); })}>Say what to change</button>
      {item.state === "done" && <button className="live-primary" disabled={busy} onClick={() => void run(async () => { await actions.send(`Looks good: ${item.title}`); look(); })}><Icon icon={Check} size={14} /> Looks good</button>}
      {item.state === "stopped" && item.offers.map(offer => <button className="live-primary" key={offer} disabled={busy} onClick={() => void run(() => actions.send(offer))}>{offer}</button>)}
    {extra}</footer>;
  return <div className={`live-detail live-kind-${item.kind}`}>{large.view}<LiveHeading item={item} back={back} />
    <div className="live-content">
      {item.kind === "media" ? <LiveMedia item={item} actions={actions} onCompare={onCompare} footer={footer} /> : <>
        {item.kind === "job" && <Progress item={item} />}
        <div className={`live-stage ${item.kind === "job" ? "live-pair" : ""}`}>
          {item.kind === "job" && entries[0] && <figure><LiveOpenable item={item} entry={entries[0]} open={large.open} /><figcaption>First try <small>{timeOf(entries[0].at)}</small><OpenFilm entry={entries[0]} open={large.open} /></figcaption></figure>}
          {item.kind === "page" && !picked ? <LivePage item={item}>{browser}</LivePage> : selected ? <figure><LiveOpenable item={item} entry={selected} open={large.open} />{item.kind === "job" && <figcaption>{picked ? selected.title : item.state === "stopped" ? `Last saved: ${selected.title}` : "Latest"} <small>{timeOf(selected.at)}</small><OpenFilm entry={selected} open={large.open} /></figcaption>}</figure> : <p className="live-empty">Waiting for the first picture.</p>}
          {picked && item.kind !== "job" && <div className="live-past"><strong>{selected?.title}</strong><small>as it was at {timeOf(selected?.at || 0)}</small><button onClick={() => setPicked(null)}>Back to the newest</button></div>}
        </div>
        {item.state !== "stopped" && <LiveHistory item={item} selected={selected} choose={setPicked} />}
        {item.note && item.state !== "stopped" && <div className="live-note"><small>What changed</small><p>{item.note}</p></div>}
      </>}
      {item.problem && <div className="live-problem"><h3>{item.problem.title}</h3>{item.problem.lines.map((line, i) => <p key={i}>{line}</p>)}</div>}
      {item.state === "stopped" && <details className="live-history-disclosure"><summary>Earlier states</summary><LiveHistory item={item} selected={selected} choose={setPicked} />{item.note && <p>{item.note}</p>}</details>}
    </div>
    {item.kind !== "media" && <Facts item={item} />}{item.kind === "job" && <PlainLog item={item} api={api} />}
    {error && <p role="alert" className="live-error">{error}</p>}
    {item.kind !== "media" && footer(null)}</div>;
}
