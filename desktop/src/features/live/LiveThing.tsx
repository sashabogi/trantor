import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, ChevronLeft, CircleAlert, Clock, Columns2, LoaderCircle, Maximize2 } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveApi } from "./api";
import { AnswerButtons, useAnswer } from "./LiveAnswer";
import { LiveAsset } from "./LiveAsset";
import { appState, countOf } from "./library";
import { LiveCompare } from "./LiveCompare";
import { FormSwitch, inForm, plays } from "./LiveForms";
import { LiveOpenable, opensLarge, useLarge, type OpenLarge } from "./LiveLarge";
import { MarkText } from "./LiveLibrary";
import { LivePage } from "./LivePage";
import type { LiveActions } from "./LivePanel";
import { PlayBar, usePlayer } from "./LivePlayer";
import { LiveThumb, NearView, SoundBars } from "./LiveThumb";
import { currentVersion, dayTime, displayEntries, duration, isActive, makerOf, posterOf, quietText, timeOf, versionsOf, type LiveEntry, type LiveItem, type LiveVersion } from "./model";

export function Progress({ item }: { item: LiveItem }) {
  return item.progress !== null && item.state === "running" ? <div className="live-progress" data-quiet={!isActive(item) || undefined}><progress value={item.progress} max="1" aria-label="Progress" /><span>{Math.round(item.progress * 100)}%</span></div> : null;
}
function State({ item }: { item: LiveItem }) {
  const quiet = quietText(item), ended = item.endedAt || item.updatedAt;
  return <div className="live-step"><span data-state={item.state} data-quiet={!!quiet || undefined}><Icon icon={item.state === "done" ? Check : item.state === "stopped" ? CircleAlert : isActive(item) ? LoaderCircle : Clock} size={14} /></span>{item.state === "done" ? `Finished ${dayTime(ended)}` : item.state === "stopped" ? `Stopped ${dayTime(ended)}` : quiet || item.step}
    {!!item.stepTotal && item.stepNumber > 0 && item.state !== "done" && !quiet && <small>Step {item.stepNumber} of {item.stepTotal}</small>}{(item.by || item.place) && <small>{makerOf(item.by)} {item.place}</small>}</div>;
}
function Facts({ item }: { item: LiveItem }) {
  const going = item.state === "running";
  const facts = [["Machine", item.kind === "job" ? item.machine : ""], [going ? "Time so far" : "Total time", duration(item)], ["Still to go", going ? item.leftText : ""], [going ? "Cost so far" : "Total cost", item.costText], ["Last change", going ? timeOf(item.updatedAt) : ""], ["Saved in", item.savedIn]];
  return <dl className="live-facts">{facts.filter(([, value]) => value).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>;
}
function PlainLog({ item, api }: { item: LiveItem; api: LiveApi }) {
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState(item.log);
  useEffect(() => { let alive = true; if (open) void api.item(item.project, item.id).then(result => { if (alive && result) setLog(result.log); }).catch(() => { if (alive) setLog(["The log could not be loaded."]); }); return () => { alive = false; }; }, [open, item.id, item.project, item.rev, api]);
  return <details className="live-log" open={open} onToggle={e => setOpen(e.currentTarget.open)}><summary>Plain log</summary><pre>{log.join("\n") || "No lines yet."}</pre></details>;
}
function Stage({ item, entry, open, page }: { item: LiveItem; entry?: LiveEntry; open: OpenLarge; page?: ReactNode }) {
  const host = useRef<HTMLDivElement>(null), player = usePlayer(host);
  const [muted, setMuted] = useState(false);
  useEffect(() => { for (const node of player.nodes()) node.muted = muted; });
  if (page) return <div className="live-stage">{page}</div>;
  if (!entry) return <div className="live-stage"><p className="live-empty">{item.state === "running" ? "Waiting for the first picture." : "This has no files."}</p></div>;
  const film = entry.type === "film";
  return <><div ref={host} className="live-stage" data-type={entry.type} {...player.events} onClick={e => { if (film && e.target instanceof HTMLVideoElement) void player.toggle(); }}>
    <LiveOpenable key={entry.id} item={item} entry={entry} open={open} controls={false} />{entry.type === "sound" && <SoundBars />}</div>
    {plays(entry) && <PlayBar player={player} name={entry.title} quiet={{ muted, change: setMuted }} />}</>;
}
type VersionsProps = { item: LiveItem; versions: LiveVersion[]; shown?: LiveVersion; api: LiveApi; form: string; pick: (version: LiveVersion) => void; compare: (version: LiveVersion) => void };
function Versions({ item, versions, shown, api, form, pick, compare, sectionRef }: VersionsProps & { sectionRef?: React.RefObject<HTMLElement | null> }) {
  const current = currentVersion(item, versions);
  return <section ref={sectionRef} className="live-versions" aria-label="Versions"><h3>Versions <span>{versions.length > 1 ? `${versions.length}, newest first` : versions.length}</span></h3>
    <ul>{versions.map(version => {
      const entry = inForm(version, form), has = item.inApp?.version === version.version;
      const addedAfter = version.entries.some(e => e.afterApproval);
      return <li key={version.version} data-shown={version === shown || undefined}><button aria-pressed={version === shown} aria-label={`Show version ${version.version}`} onClick={() => pick(version)}><LiveThumb api={api} project={item.project} id={item.id} entry={entry} poster={entry && posterOf(item, entry)} kind={item.kind} /></button>
        <div><p><strong>Version {version.version}</strong>{version === current && <em>Current</em>}<small>{dayTime(version.madeAt)}{addedAfter ? " · Added after your yes" : ""}</small></p>
          {(version.changed || entry) && <p>{version.changed || entry?.title}</p>}{item.inApp && <small>{has ? `In the app since build ${item.inApp.build}` : "Not in the app"}</small>}{version === current && <MarkText mark={item.mark} />}
          {version !== current && <button aria-label={`Compare version ${version.version} with version ${current.version}`} onClick={() => compare(version)}><Icon icon={Columns2} size={14} /> Compare</button>}</div></li>;
    })}</ul></section>;
}
function Parts({ item, api, open }: { item: LiveItem; api: LiveApi; open: OpenLarge }) {
  const [shown, setShown] = useState(false), parts = item.parts ?? [];
  if (!parts.length) return null;
  return <details className="live-parts" open={shown} onToggle={e => setShown(e.currentTarget.open)}><summary>Made from {countOf(parts.length, "file")}</summary>
    {shown && <ul>{parts.map(part => <li key={part.id}>{opensLarge(part) ? <button aria-label={`Open ${part.title} large`} aria-haspopup="dialog" onClick={e => open(part, e.currentTarget)}><LiveThumb api={api} project={item.project} id={item.id} entry={part} poster={posterOf(item, part)} /></button> : <div className="live-frame"><LiveAsset item={item} entry={part} /></div>}<span>{part.title}</span></li>)}</ul>}</details>;
}
export type ThingProps = { item: LiveItem; api: LiveApi; actions: LiveActions; project: string; library: boolean; reload: () => void; browser?: ReactNode; back?: () => void; backLabel?: string; widen: () => void };
export function LiveThing({ item, api, actions, project, library, reload, browser, back, backLabel, widen }: ThingProps) {
  const body = useRef<HTMLDivElement>(null);
  const versionsRef = useRef<HTMLElement>(null);
  const [picked, setPicked] = useState<number | null>(null), [form, setForm] = useState("wide"), [against, setAgainst] = useState<number | null>(null);
  const versions = versionsOf(item), current = currentVersion(item, versions), shown = versions.find(v => v.version === picked) ?? current;
  // Before there is a version, the newest file it is made from stands for it.
  const entry = inForm(shown, form) ?? displayEntries(item).slice(-1)[0], newest = shown === current;
  const answer = useAnswer({ item, api, actions, library, reload });
  // Newest first throughout, so "1 of 23" is the newest entry, and the arrows walk back in time.
  const large = useLarge(item, [...versions.flatMap(v => v.entries), ...(item.parts ?? []).slice().reverse()]);
  const changed = shown?.changed || (newest ? item.note : "");
  const page = item.kind === "page" && newest && item.url ? <LivePage item={item}>{browser}</LivePage> : undefined;
  const show = (version: LiveVersion) => { setPicked(version === current ? null : version.version); body.current?.scrollTo?.({ top: 0 }); };
  const compare = (version: LiveVersion) => { setAgainst(version.version); widen(); };
  const seeNew = () => { versionsRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" }); };
  const other = versions.find(v => v.version === against);
  if (other && current) return <LiveCompare item={item} versions={versions} current={current} other={other} form={form} setForm={setForm} actions={actions} answer={answer} library={library} back={() => setAgainst(null)} />;
  return <div className="live-thing" data-page={!!page || undefined}>{large.view}<header className="live-heading">{back && <button className="live-back" onClick={back}><Icon icon={ChevronLeft} size={14} />{backLabel ?? `Everything in ${project}`}</button>}
      <h2>{item.title}</h2><State item={item} />
      {(shown && shown.entries.length > 1 || entry && opensLarge(entry)) && <div className="live-forms"><FormSwitch entries={shown?.entries ?? []} shown={entry} choose={setForm} />{entry && opensLarge(entry) && <button aria-label={`Open ${entry.title} large`} aria-haspopup="dialog" onClick={e => large.open(entry, e.currentTarget)}><Icon icon={Maximize2} size={14} /> Full screen</button>}</div>}</header>
    <div ref={body} className="live-thing-body"><NearView root={body}>
      <Progress item={item} />
      {!newest && shown && <p className="live-past" role="status">You see version {shown.version}, from {dayTime(shown.madeAt)}. <button onClick={() => setPicked(null)}>Back to the current one</button></p>}
      <Stage item={item} entry={entry} open={large.open} page={page} />
      <div className="live-below">{item.problem && <div className="live-problem"><h3>{item.problem.title}</h3>{item.problem.lines.map((line, i) => <p key={i}>{line}</p>)}</div>}
      <div className="live-about">{changed && <div><small>What changed</small><p>{changed}</p></div>}{library && shown && item.inApp !== undefined && <div><small>In the app</small><p>{appState(item.inApp, shown.version)}</p></div>}
        <AnswerButtons item={item} entry={entry} answer={answer} actions={actions} onSeeNew={versions.length ? seeNew : undefined}>{!newest && current && shown && <button onClick={() => compare(shown)}><Icon icon={Columns2} size={14} /> Compare with version {current.version}</button>}</AnswerButtons></div>
      {!!versions.length && <Versions sectionRef={versionsRef} item={item} versions={versions} shown={shown} api={api} form={form} pick={show} compare={compare} />}
      <Parts item={item} api={api} open={large.open} /><Facts item={item} />{item.kind === "job" && <PlainLog item={item} api={api} />}</div>
    </NearView></div></div>;
}
