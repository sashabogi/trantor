import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronLeft, Hand, Minus, Pencil, Plus, Undo2, Volume2 } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { Select } from "../../v2/ui/Select";
import { AnswerTrouble, GoodButton, type Answer } from "./LiveAnswer";
import { LiveAsset } from "./LiveAsset";
import { countOf, inAppText } from "./library";
import { FormSwitch, inForm, plays } from "./LiveForms";
import { NOTHING, PictureStage, STEP } from "./LiveLarge";
import type { LiveActions } from "./LivePanel";
import { PlayBar, usePlayer } from "./LivePlayer";
import { LiveAsk } from "./LiveStop";
import { fromShared, MOST, TOGETHER, toShared, type SharedView, type View } from "./largeZoom";
import { dayTime, type LiveEntry, type LiveItem, type LiveVersion } from "./model";

type Zoom = { shared: SharedView; change: (next: (now: SharedView) => SharedView) => void };
/** Both pictures follow one view, each in its own size. */
function Picture({ item, entry, zoom }: { item: LiveItem; entry: LiveEntry; zoom: Zoom }) {
  const [picture, setPicture] = useState(NOTHING), [stage, setStage] = useState(NOTHING), { shared, change } = zoom;
  // Before its size is known a picture has no say in the common view. The function itself stays the same, so measuring can't set off another measuring.
  const sizes = useRef({ picture, stage }); sizes.current = { picture, stage };
  const setView = useCallback((next: (now: View) => View) => {
    const { picture, stage } = sizes.current;
    if (picture.width && stage.width) change(now => toShared(next(fromShared(now, picture, stage)), picture, stage));
  }, [change]);
  return <PictureStage gentle item={item} entry={entry} view={fromShared(shared, picture, stage)} setView={setView} picture={picture} setPicture={setPicture} stage={stage} setStage={setStage} />;
}
type SideProps = { item: LiveItem; version: LiveVersion; versions: LiveVersion[]; taken: number; current: boolean; form: string; zoom: Zoom; choose: (version: number) => void; children: React.ReactNode };
function Side({ item, version, versions, taken, current, form, zoom, choose, children }: SideProps) {
  const entry = inForm(version, form), [seconds, setSeconds] = useState(0);
  if (!entry) return null;
  const has = item.inApp?.version === version.version;
  return <figure onLoadedMetadata={e => { if (e.target instanceof HTMLMediaElement && Number.isFinite(e.target.duration)) setSeconds(Math.round(e.target.duration)); }}>
    <div className="live-compare-stage" data-type={entry.type} data-version={version.version}>{entry.type === "image" ? <Picture key={entry.id} item={item} entry={entry} zoom={zoom} /> : <LiveAsset key={entry.id} item={item} entry={entry} controls={false} />}</div>
    <figcaption><Select aria-label={current ? "Version on this side, the current one" : "Version on this side"} value={version.version} onChange={e => choose(Number(e.target.value))}>{versions.map(v => <option key={v.version} value={v.version} disabled={v.version === taken}>Version {v.version}</option>)}</Select>
      <small>{dayTime(version.madeAt)}{plays(entry) && seconds > 0 && `, ${countOf(seconds, "second")}`}</small>
      {current && item.mark === "waits" && <span className="live-mark" data-mark="waits"><Icon icon={Hand} size={14} />Waits for you</span>}{item.inApp && <span>{has ? inAppText(item.inApp) : "Not in the app"}</span>}
      <p>{version.changed || entry.title}</p><div className="live-answer">{children}</div></figcaption></figure>;
}
type Props = { item: LiveItem; versions: LiveVersion[]; current: LiveVersion; other: LiveVersion; form: string; setForm: (form: string) => void; actions: LiveActions; answer: Answer; library: boolean; back: () => void };
export function LiveCompare({ item, versions, current, other, form, setForm, actions, answer, library, back }: Props) {
  const [pair, setPair] = useState<[number, number]>([current.version, other.version]);
  const [sound, setSound] = useState(0), [shared, setShared] = useState<SharedView>(TOGETHER);
  const host = useRef<HTMLDivElement>(null), player = usePlayer(host), title = useRef<HTMLHeadingElement>(null);
  const sides = pair.map(number => versions.find(v => v.version === number) ?? current), entries = sides.map(v => inForm(v, form));
  const together = entries.some(plays), pictures = entries.every(e => e?.type === "image");
  useEffect(() => title.current?.focus(), []);
  useEffect(() => { host.current?.querySelectorAll<HTMLElement>("figure").forEach((side, i) => side.querySelectorAll<HTMLMediaElement>("video, audio").forEach(node => { node.muted = i !== sound; })); });
  const choose = (side: number, version: number) => { player.pause(); player.seek(0); setPair(now => side ? [now[0], version] : [version, now[1]]); };
  // Choosing the newest means "follow the newest" again, so a later version is shown by itself.
  const makeCurrent = (version: LiveVersion) => answer.goBack(version.version, current.version, version === versions[0] ? null : inForm(version, form)?.id ?? null);
  const zoom = (times: number) => setShared(now => times <= 1 ? TOGETHER : { ...now, times: Math.min(MOST * 2, times) });
  return <div className="live-thing"><header className="live-heading live-compare-head"><div><button className="live-back" onClick={back}><Icon icon={ChevronLeft} size={14} />{item.title}</button><h2 ref={title} tabIndex={-1}>Two versions side by side</h2></div>
      <FormSwitch entries={sides.find(v => v.entries.length > 1)?.entries ?? []} shown={entries.find((_, i) => sides[i].entries.length > 1)} choose={next => { player.pause(); player.seek(0); setForm(next); }} /></header>
    <div className="live-compare-body"><div ref={host} className="live-compare" {...player.events}>{sides.map((version, side) => <Side key={side} item={item} version={version} versions={versions} taken={pair[1 - side]} current={version === current} form={form} zoom={{ shared, change: setShared }} choose={number => choose(side, number)}>
      {version === current ? item.state === "done" && <GoodButton item={item} answer={answer} /> : library && <LiveAsk question={`Make version ${version.version} the current one?`} yes="Yes, go back to it" no={`Keep version ${current.version}`} disabled={answer.busy} act={() => void makeCurrent(version)}><Icon icon={Undo2} size={14} /> Go back to this one</LiveAsk>}</Side>)}</div></div>
    <footer className="live-compare-foot">{(answer.error || answer.backUntold !== null) && <div className="live-answer live-compare-trouble"><AnswerTrouble answer={answer} /></div>}{together && <PlayBar player={player} name="both versions" />}
      <div>{together && <><Icon icon={Volume2} size={16} /><span>Sound from</span><div className="live-segment" role="group" aria-label="Sound from">{pair.map((number, i) => <button key={i} aria-pressed={sound === i} onClick={() => setSound(i)}>Version {number}</button>)}</div></>}
        {pictures && <div className="live-zoom" role="group" aria-label="Size of both"><button aria-label="Smaller" disabled={shared.times <= 1} onClick={() => zoom(shared.times / STEP)}><Icon icon={Minus} size={14} /></button><output aria-label="Shown at">{Math.round(shared.times * 100)}%</output><button aria-label="Larger" onClick={() => zoom(shared.times * STEP)}><Icon icon={Plus} size={14} /></button><button aria-pressed={shared.times <= 1} onClick={() => zoom(1)}>Fit</button></div>}
        <button disabled={answer.busy} onClick={() => void answer.run(async () => { await actions.draft(item, entries[0]); answer.look(); })}><Icon icon={Pencil} size={14} /> Say what to change</button></div></footer></div>;
}
