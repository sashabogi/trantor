import { Icon } from "../../v2/ui/Icon";
import { useEffect, useState, type ReactNode } from "react";
import { Eye, Globe, X, Check, CircleAlert, LoaderCircle, Clock } from "lucide-react";
import type { LiveApi } from "./api";
import { LiveFiles } from "./files";
import { LiveFilesContext, LivePicture } from "./LiveAsset";
import { displayEntries, isActive, makerOf, quietText, timeOf, type LiveEntry, type LiveItem } from "./model";
import { LiveLibrary } from "./LiveLibrary";
import { LiveThing, Progress } from "./LiveThing";
import { useLibrary } from "./useLibrary";
import { useLiveThing } from "./useLiveThing";
import { newestFirst } from "./railGroups";
import type { SideArea } from "./useLiveWorkspace";
import { useDocumentVisible, whenInSight } from "./sight";
import "./live.css";
export type LiveActions = { send: (text: string) => Promise<void>; draft: (item: LiveItem, entry?: LiveEntry) => Promise<void> };
export function SideSwitch({ view, placement, onView, onPlacement, onClose }: Pick<SideArea, "view" | "placement"> & { onView: (view: SideArea["view"]) => void; onPlacement: (placement: SideArea["placement"]) => void; onClose: () => void }) {
  return <header className="live-toolbar"><div role="group" aria-label="Side area" className="live-segment"><button aria-pressed={view === "live"} onClick={() => onView("live")}><Icon icon={Eye} size={14} />Live</button><button aria-pressed={view === "browser"} onClick={() => onView("browser")}><Icon icon={Globe} size={14} />Browser</button></div><span className="live-grow" />
    <button aria-label={`Side ${view === "live" ? "Live" : "browser"}`} aria-pressed={placement === "side"} onClick={() => onPlacement("side")}>Side</button><button aria-label={`Wide ${view === "live" ? "Live" : "browser"}`} aria-pressed={placement === "wide"} onClick={() => onPlacement("wide")}>Wide</button><button aria-label={view === "live" ? "Close Live" : "Close browser"} className="live-quiet" onClick={onClose}><Icon icon={X} size={14} /></button></header>;
}
type PanelProps = { items: LiveItem[]; api: LiveApi; area: SideArea; change: (patch: Partial<SideArea>) => void; close: () => void; browser?: ReactNode; actions: LiveActions; project?: string; allPress?: number };
/** A finished thing that is open counts as looked at. */
function useLooked({ api, area, change }: Pick<PanelProps, "api" | "area" | "change">, item?: LiveItem) {
  const visible = useDocumentVisible();
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  const ended = item && item.state !== "running" && !item.seen ? item : undefined;
  useEffect(() => {
    if (!ended || !visible || !area.open || area.view !== "live") return;
    let alive = true;
    setError("");
    void api.seen(ended.project, ended.id, ended.rev).then(result => {
      if (alive && result === null && !area.dismissed.includes(ended.id)) change({ dismissed: [...area.dismissed, ended.id].slice(-500) });
    }).catch(() => { if (alive) setError("Live could not save that you looked."); });
    return () => { alive = false; };
  }, [api, ended?.project, ended?.id, ended?.rev, visible, area.open, area.view, retry]);
  return error && <p role="alert" className="live-error">{error} <button onClick={() => setRetry(v => v + 1)}>Try again</button></p>;
}
export function LivePanel({ items, api, area, change, close, browser, actions, project = items[0]?.project ?? "this project", allPress = 0 }: PanelProps) {
  const [scope, setScope] = useState<{ api: LiveApi; files: LiveFiles } | null>(null);
  useEffect(() => { const files = new LiveFiles(api.file, undefined, whenInSight); setScope({ api, files }); return () => files.dispose(); }, [api, area.selected]);
  const files = scope?.api === api ? scope.files : null, visible = useDocumentVisible();
  // Parts and the large view play without the common player.
  useEffect(() => { if (!visible) document.querySelectorAll<HTMLMediaElement>(".live-panel video, .live-panel audio, .live-large video").forEach(node => node.pause()); }, [visible]);
  const [selectedContext, setSelectedContext] = useState<{ id: string; project: string; fromDone?: boolean } | null>(null);
  const [subview, setSubview] = useState<"list" | "done" | "tidy">("list");
  const [undo, setUndo] = useState<{ batchId: string; count: number } | null>(null);
  useEffect(() => { if (allPress > 0) setSubview("list"); }, [allPress]);
  useEffect(() => { if (!area.open) setUndo(null); }, [area.open]);
  const selectedProject = selectedContext && selectedContext.id === area.selected ? selectedContext.project : project;
  const fromDone = Boolean(selectedContext && selectedContext.id === area.selected && selectedContext.fromDone);
  const library = useLibrary(api, project, items, !area.selected, visible, allPress), old = library.supported === false;
  const row = items.find(i => i.id === area.selected && i.project === selectedProject) ?? (old && items.length === 1 ? items[0] : undefined);
  const thing = useLiveThing(api, selectedProject, area.selected, row, !old, visible), item = thing.item;
  const [gone, setGone] = useState(false);
  useEffect(() => {
    if (thing.gone) {
      setGone(true);
      setSubview(fromDone ? "done" : "list");
      setSelectedContext(null);
      change({ selected: undefined });
    }
  }, [thing.gone]);
  const choose = (selected: string, itemProject?: string, openedFromDone?: boolean) => {
    setGone(false);
    setSelectedContext(itemProject || openedFromDone ? { id: selected, project: itemProject ?? project, fromDone: openedFromDone } : null);
    change({ selected });
  };
  const goBack = () => {
    const returnToDone = fromDone;
    setSelectedContext(null);
    setSubview(returnToDone ? "done" : "list");
    change({ selected: undefined });
  };
  const looked = useLooked({ api, area, change }, item);
  return <LiveFilesContext.Provider value={files}><section className={`live-panel ${area.placement === "wide" ? "live-wide" : ""}`} aria-label="Live">
    <SideSwitch view="live" placement={area.placement} onView={view => change({ view })} onPlacement={placement => change({ placement })} onClose={close} />
    {looked}{thing.failed && <p role="alert" className="live-error">The hub does not answer. {item ? "What you see may be old." : "This could not open."} <button onClick={thing.again}>Try again</button></p>}
    {item ? <LiveThing key={`${item.project}:${item.id}`} item={item} api={api} actions={actions} project={selectedProject} library={library.supported === true || !!item.versions} reload={thing.again} widen={() => change({ placement: "wide" })} browser={browser} back={!old || items.length > 1 ? goBack : undefined} backLabel={fromDone ? `Done · ${selectedProject}` : undefined} />
      : area.selected && !old ? <p className="live-empty" role="status">{thing.failed ? "" : "Loading…"} <button onClick={goBack}>{fromDone ? "Done" : `Everything in ${project}`}</button></p>
        : old ? <LiveOverview items={items} choose={id => choose(id)} />
          : <LiveLibrary library={library} notice={gone ? "That is no longer in Live. Here is everything that is." : undefined} api={api} project={project} items={items} wide={area.placement === "wide"} choose={choose} subview={subview} onSubview={setSubview} undo={undo} onUndoChange={setUndo} />}
  </section></LiveFilesContext.Provider>;
}
/** The list of a hub that has no library yet. */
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
