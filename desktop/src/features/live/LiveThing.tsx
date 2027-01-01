import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Archive, Check, ChevronLeft, CircleAlert, Clock, Columns2, LoaderCircle, Maximize2, RotateCcw, Undo2 } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { LiveApi } from "./api";
import { compose, draftAny, emptyDraft, loadDraft, perOf, saveDraft, storedOf, answerLimit, type LiveDraft } from "./answer";
import { AnswerButtons, useAnswer } from "./LiveAnswer";
import { LiveAnswerColumn } from "./LiveAnswerColumn";
import { LiveAsset } from "./LiveAsset";
import { appState, countOf } from "./library";
import { LiveCompare } from "./LiveCompare";
import { FormSwitch, inForm, plays } from "./LiveForms";
import { LiveOpenable, opensLarge, useLarge, type OpenLarge } from "./LiveLarge";
import { LiveNotes } from "./LiveNotes";
import { MarkText } from "./LiveLibrary";
import { LivePage } from "./LivePage";
import type { LiveActions } from "./LivePanel";
import { PlayBar, usePlayer } from "./LivePlayer";
import { LiveStrip } from "./LiveStrip";
import { LiveThumb, NearView, SoundBars } from "./LiveThumb";
import { sendLiveAnswer } from "./actions";
import { currentVersion, dayTime, displayEntries, isActive, makerOf, quietText, timeOf, versionsOf, type LiveEntry, type LiveItem, type LiveVersion } from "./model";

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
function duration(item: LiveItem) {
  const minutes = Math.max(0, Math.round(((item.endedAt || item.updatedAt) - item.startedAt) / 60000));
  if (minutes < 1) return "under a minute";
  return minutes < 60 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}
function PlainLog({ item, api }: { item: LiveItem; api: LiveApi }) {
  const [open, setOpen] = useState(false);
  const [log, setLog] = useState(item.log);
  useEffect(() => { let alive = true; if (open) void api.item(item.project, item.id).then(result => { if (alive && result) setLog(result.log); }).catch(() => { if (alive) setLog(["The log could not be loaded."]); }); return () => { alive = false; }; }, [open, item.id, item.project, item.rev, api]);
  return <details className="live-log" open={open} onToggle={e => setOpen(e.currentTarget.open)}><summary>Plain log</summary><pre>{log.join("\n") || "No lines yet."}</pre></details>;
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
function posterOf(item: LiveItem, entry?: LiveEntry | null) {
  return entry?.type === "image" ? entry : item.entries.find(e => e.id === entry?.poster && e.type === "image");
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
  // #19542: newest first, so "1 of 10" is the newest picture of the shown version.
  const ordered = useMemo(() => (shown?.entries ?? []).slice().reverse(), [shown]);
  const [index, setIndex] = useState(0);
  useEffect(() => { setIndex(0); body.current?.scrollTo?.({ top: 0 }); }, [shown?.version]);
  const entry = ordered[Math.min(index, Math.max(0, ordered.length - 1))];
  // Before there is a version, the newest file it is made from stands for it.
  const display = entry ?? (shown ? inForm(shown, form) : undefined) ?? displayEntries(item).slice(-1)[0], newest = shown === current;
  // A new picture measures its own box; until it loads no old ratio may shape it.
  useEffect(() => { host.current?.style.removeProperty("--live-ar"); host.current?.parentElement?.style.removeProperty("--live-ar"); }, [display?.id]);
  const answer = useAnswer({ item, api, actions, library, reload });
  const large = useLarge(item, [...versions.flatMap(v => v.entries), ...(item.parts ?? []).slice().reverse()]);
  const changed = shown?.changed || (newest ? item.note : "");
  const page = item.kind === "page" && newest && item.url ? <LivePage item={item}>{browser}</LivePage> : undefined;
  const host = useRef<HTMLDivElement>(null), player = usePlayer(host);
  const [muted, setMuted] = useState(false);
  useEffect(() => { for (const node of player.nodes()) node.muted = muted; });
  const [draft, setDraftState] = useState<LiveDraft>(() => loadDraft(item.project, item.id));
  const [showDetails, setShowDetails] = useState(false);
  const setDraft = (next: LiveDraft) => { setDraftState(next); saveDraft(item.project, item.id, next); };
  const show = (version: LiveVersion) => { setPicked(version === current ? null : version.version); };
  const compare = (version: LiveVersion) => { setAgainst(version.version); widen(); };
  const other = versions.find(v => v.version === against);
  const filmDuration = (held: LiveEntry) => held.type === "film" && player.length ? player.length : undefined;
  const composed = useMemo(() => compose(item, ordered, draft, filmDuration), [item, ordered, draft, player.length]);
  // The hub keeps a note at 500 characters, 50 notes, 4000 in all; over the limit the field says so, nothing is lost.
  const limit = useMemo(() => answerLimit(draft, composed.text), [draft, composed.text]);
  const filmMoment = () => {
    if (!entry || entry.type !== "film" || !player.length) return null;
    player.pause();
    return { t: Math.min(1, player.time / player.length), duration: player.length };
  };
  const step = (by: number) => ordered.length && setIndex(now => (now + by + ordered.length) % ordered.length);
  useEffect(() => {
    const keys = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || ordered.length < 2) return;
      // SAFETY: the keydown target is an Element of this document when the listener runs on window.
      const target = event.target as HTMLElement | null;
      if (target instanceof HTMLElement && target.closest("textarea, input, select, [contenteditable=true]")) return;
      if (event.key === "ArrowLeft") { event.preventDefault(); step(-1); }
      else if (event.key === "ArrowRight") { event.preventDefault(); step(1); }
    };
    window.addEventListener("keydown", keys, true);
    return () => window.removeEventListener("keydown", keys, true);
  }, [ordered.length]);
  const send = () => answer.run(async () => {
    if (!draftAny(draft) || limit) return;
    // A yes goes first: never say yes in the chat and leave the mark behind.
    if (composed.approval && library && item.mark !== "approved") await api.mark(item.project, item.id, { mark: "approved" });
    const targets = ordered.filter(held => perOf(draft, held.id).notes.length).map(held => ({ entry: held, notes: perOf(draft, held.id).notes }));
    await sendLiveAnswer(api, item, targets, composed.text);
    if (item.ask) await api.answerAsk(item.project, item.ask.to, item.ask.id, composed.text).catch(() => { /* The chat message already carries it. */ });
    // Kept on the item; an older hub without the route got the message only.
    await api.answer(item.project, item.id, storedOf(item, ordered, draft, filmDuration)).catch(() => {});
    answer.look();
    setDraftState(emptyDraft());
    saveDraft(item.project, item.id, emptyDraft());
    reload();
  });
  if (other && current) return <LiveCompare item={item} versions={versions} current={current} other={other} form={form} setForm={setForm} actions={actions} answer={answer} library={library} back={() => setAgainst(null)} />;
  const asked = Boolean(item.ask);
  const settled = item.putAway !== undefined || Boolean(item.chatAnswer) && item.mark !== "waits";
  const legacy = settled || item.mark === "waits" && !asked;
  const maker = makerOf(item.by);
  const question = item.ask?.text || (item.mark === "waits" ? item.waitReason || item.title : "");
  const quiet = quietText(item);
  const stepLine = quiet || [item.state !== "done" ? item.step : "", item.state !== "done" && item.stepNumber > 0 && item.stepTotal > 0 ? `Step ${item.stepNumber} of ${item.stepTotal}` : ""].filter(Boolean).join(". ");
  const signs: ("chosen" | "refused" | null)[] = ordered.map(held => perOf(draft, held.id).pick === "this" ? "chosen" : perOf(draft, held.id).pick === "not" ? "refused" : null);
  const undoNote = () => { if (!entry) return; const per = perOf(draft, entry.id); if (per.notes.length) setDraft({ ...draft, per: { ...draft.per, [entry.id]: { ...per, notes: per.notes.slice(0, -1) } } }); };
  const pickForm = (next: string) => {
    setForm(next);
    const at = ordered.findIndex(held => (held.format ?? held.id) === next);
    if (at >= 0) setIndex(at);
  };
  const pair = Boolean(shown && shown.entries.some(e => e.format === "tall") && shown.entries.some(e => e.format === "wide"));
  const noted = entry ? perOf(draft, entry.id).notes.length : 0;
  const noteAble = !legacy && !page && Boolean(display) && (display!.type === "image" || display!.type === "film");
  const hint = !entry ? "" : entry.type === "film" ? "Click to stop and write at that moment." : asked ? "Click a spot to write. Drag for an arrow." : "Click a spot if you want to say something.";
  return <div className="live-thing" data-page={!!page || undefined}>{large.view}<header className="live-heading">
      <div className="live-heading-row">{back && <button className="live-back" onClick={back}><Icon icon={ChevronLeft} size={14} />{backLabel ?? `Everything in ${project}`}</button>}
        <span className="live-grow" />
        <button className="live-quiet" aria-expanded={showDetails} onClick={() => setShowDetails(now => !now)}>Details</button>
        {item.putAway
          ? <button className="live-quiet" disabled={answer.busy} onClick={() => void answer.bringBack()}><Icon icon={RotateCcw} size={14} /> Bring back</button>
          : item.state !== "running" && <button className="live-quiet" disabled={answer.busy} onClick={() => void answer.putAway()}><Icon icon={Archive} size={14} /> Put away</button>}</div>
      {legacy ? <><h2>{item.title}</h2><State item={item} /></> : <div className="live-ask-line">
          {item.answer
            ? <><span className="live-answer-tick"><Icon icon={Check} size={14} /></span><div><h1 className="live-ask-question">Sent. {maker} is at work.</h1><p className="live-ask-meta">Sent {dayTime(item.answer.at)}. New pictures will come first in the row.</p></div></>
            : asked || item.mark === "waits"
              ? <><span className="live-ask-dot" /><div><h1 className="live-ask-question">{question}</h1><p className="live-ask-meta">{item.title}, from {maker}. {item.state === "done" ? `Ready since ${timeOf(item.endedAt || item.updatedAt)}.` : stepLine}</p></div></>
              : <><span className="live-ask-dot" data-work /><div><h1 className="live-ask-question">{item.state === "done" || item.state === "stopped" ? "Finished." : "Work in progress."}<br />Nothing for you to decide.</h1><p className="live-ask-meta">{item.title}, from {maker}.{stepLine ? ` ${stepLine}.` : ""}</p></div></>}
      </div>}
    </header>
    <div ref={body} className="live-thing-body"><NearView root={body}>
      <Progress item={item} />
      {!newest && shown && <p className="live-past" role="status">You see version {shown.version}, from {dayTime(shown.madeAt)}. <button onClick={() => setPicked(null)}>Back to the current one</button></p>}
      {!!ordered.length && <LiveStrip api={api} project={item.project} item={item.id} entries={ordered} index={Math.min(index, ordered.length - 1)} onPick={setIndex} onStep={step} sign={i => signs[i] ?? null} />}
      <div className="live-detail">
        <div className="live-detail-stage">
          {display && (display.type === "image" || display.type === "film") && !page
            ? <div className="live-tools"><span>{noteAble ? hint : ""}</span><span className="live-grow" />{pair && <FormSwitch entries={shown?.entries ?? []} shown={display} choose={pickForm} />}{noteAble && <button disabled={!noted} onClick={undoNote}><Icon icon={Undo2} size={14} /> Undo</button>}{opensLarge(display) && <button className="live-quiet" aria-label={`Open ${display.title} large`} aria-haspopup="dialog" onClick={e => large.open(display, e.currentTarget)}><Icon icon={Maximize2} size={14} /></button>}</div>
            : null}
          {page ? <div className="live-stage">{page}</div>
            : !display ? <div className="live-stage"><p className="live-empty">{item.state === "running" ? "Waiting for the first picture." : "This has no files."}</p></div>
              : noteAble
                ? <LiveNotes key={display.id} notes={entry && display.id === entry.id ? perOf(draft, entry.id).notes : []} onChange={next => entry && setDraft({ ...draft, per: { ...draft.per, [entry.id]: { ...perOf(draft, entry.id), notes: next } } })} film={filmMoment}>
                  <div ref={host} className="live-stage" data-type={display.type} data-fit={display.type === "image" ? "" : undefined} {...player.events}>
                    <LiveOpenable key={display.id} item={item} entry={display} open={large.open} controls={false} /></div>
                </LiveNotes>
                : <div ref={host} className="live-stage" data-type={display.type} {...player.events}><LiveAsset item={item} entry={display} />{display.type === "sound" && <SoundBars />}</div>}
          {display && plays(display) && <PlayBar player={player} name={display.title} quiet={{ muted, change: setMuted }} />}
          {display && <div className="live-caption"><div><h3>{display.title}</h3><p>{changed || (display.type === "film" ? `A film${player.length ? ` of ${Math.round(player.length)} seconds` : ""}` : display.title)}. {display.madeAt ? `Made ${dayTime(display.madeAt)}.` : ""}</p></div>
            {!legacy && !newest && current && shown && <button onClick={() => compare(shown)}><Icon icon={Columns2} size={14} /> Compare with version {current.version}</button>}</div>}
        </div>
        {legacy
          ? null
          : <LiveAnswerColumn item={item} ordered={ordered} index={Math.min(index, Math.max(0, ordered.length - 1))} draft={draft} setDraft={setDraft} busy={answer.busy} error={answer.error} summary={composed.summary} limit={limit} send={() => void send()} decide={asked} sent={item.answer} answer={answer} actions={actions} />}
      </div>
      <div className="live-below">{item.problem && <div className="live-problem"><h3>{item.problem.title}</h3>{item.problem.lines.map((line, i) => <p key={i}>{line}</p>)}</div>}
        {legacy && <AnswerButtons item={item} entry={entry} answer={answer} actions={actions} onSeeNew={versions.length ? () => versionsRef.current?.scrollIntoView?.({ behavior: "smooth", block: "start" }) : undefined}>{!newest && current && shown && <button onClick={() => compare(shown)}><Icon icon={Columns2} size={14} /> Compare with version {current.version}</button>}</AnswerButtons>}
        <div className="live-details" hidden={!showDetails}>
          {changed && <div className="live-about"><div><small>What changed</small><p>{changed}</p></div>{library && shown && item.inApp !== undefined && <div><small>In the app</small><p>{appState(item.inApp, shown.version)}</p></div>}</div>}
          {!!versions.length && <Versions sectionRef={versionsRef} item={item} versions={versions} shown={shown} api={api} form={form} pick={show} compare={compare} />}
          <Parts item={item} api={api} open={large.open} /><Facts item={item} />{item.kind === "job" && <PlainLog item={item} api={api} />}</div>
      </div>
    </NearView></div></div>;
}
