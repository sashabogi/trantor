import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronLeft, ChevronRight, Maximize2, Minus, Plus, X } from "lucide-react";
import { Button } from "../../v2/ui/Button";
import { Dialog } from "../../v2/ui/Dialog";
import { Icon } from "../../v2/ui/Icon";
import { LiveAsset, useAsset } from "./LiveAsset";
import { FITTED, MOST, fitOf, moveTo, zoomTo, type Point, type Size, type View } from "./largeZoom";
import type { LiveEntry, LiveItem } from "./model";
import "./live.css";

const NOTHING: Size = { width: 0, height: 0 };
const STEP = 1.4;
const PAN = 80;
export const opensLarge = (entry: LiveEntry) => entry.type === "image" || entry.type === "film";
export type OpenLarge = (entry: LiveEntry, from: HTMLElement) => void;

/** Holds which entry is open large. `entries` is the order the arrows follow. */
export function useLarge(item: LiveItem, entries: LiveEntry[]) {
  const [id, setId] = useState<string | null>(null);
  const shown = entries.filter(opensLarge);
  const index = shown.findIndex(entry => entry.id === id);
  // WebKit doesn't focus a clicked button, and the dialog gives focus back to whatever had it.
  const open: OpenLarge = (entry, from) => { from.focus(); setId(entry.id); };
  const view = index < 0 ? null : createPortal(<LiveLarge item={item} entries={shown} index={index} show={to => setId(shown[to].id)} close={() => setId(null)} />, document.body);
  return { open, view };
}

/** A picture is its own button. Everything else keeps its controls. */
export function LiveOpenable({ item, entry, open, controls }: { item: LiveItem; entry: LiveEntry; open: OpenLarge; controls?: boolean }) {
  if (entry.type !== "image") return <LiveAsset item={item} entry={entry} controls={controls} />;
  return <button className="live-open" aria-label={`Open ${entry.title} large`} aria-haspopup="dialog" onClick={event => open(entry, event.currentTarget)}><LiveAsset item={item} entry={entry} /></button>;
}
export function OpenFilm({ entry, open }: { entry: LiveEntry; open: OpenLarge }) {
  if (entry.type !== "film") return null;
  return <button className="live-open-film" aria-label={`Open ${entry.title} large`} aria-haspopup="dialog" onClick={event => open(entry, event.currentTarget)}><Icon icon={Maximize2} size={12} /> Open large</button>;
}

function LiveLarge({ item, entries, index, show, close }: { item: LiveItem; entries: LiveEntry[]; index: number; show: (index: number) => void; close: () => void }) {
  const entry = entries[index], many = entries.length > 1;
  const [view, setView] = useState<View>(FITTED);
  const [picture, setPicture] = useState(NOTHING);
  const [stage, setStage] = useState(NOTHING);
  const step = (by: number) => show((index + by + entries.length) % entries.length);
  const fit = fitOf(picture, stage), scale = view.scale ?? fit;
  const zoom = (wish: number) => setView(now => zoomTo(now, wish, { x: 0, y: 0 }, picture, stage));
  const pan = (x: number, y: number) => setView(now => moveTo(now, { x: now.x + x, y: now.y + y }, picture, stage));
  useLayoutEffect(() => { setView(FITTED); setPicture(NOTHING); }, [entry.id]);
  useEffect(() => {
    if (entry.type === "film") document.querySelectorAll<HTMLMediaElement>(".live-panel video, .live-panel audio").forEach(node => node.pause());
  }, [entry.id, entry.type]);
  const keys = useRef<(event: KeyboardEvent) => void>(() => {});
  keys.current = event => {
    if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
    // A film's own controls use the arrows to wind.
    if (event.target instanceof HTMLVideoElement) return;
    const image = entry.type === "image";
    const actions = new Map<string, (() => void) | false>([
      ["ArrowLeft", event.shiftKey ? image && (() => pan(PAN, 0)) : many && (() => step(-1))],
      ["ArrowRight", event.shiftKey ? image && (() => pan(-PAN, 0)) : many && (() => step(1))],
      ["ArrowUp", image && (() => pan(0, PAN))], ["ArrowDown", image && (() => pan(0, -PAN))],
      ["+", image && (() => zoom(scale * STEP))], ["=", image && (() => zoom(scale * STEP))], ["-", image && (() => zoom(scale / STEP))],
      ["0", image && (() => setView(FITTED))], ["1", image && (() => zoom(1))],
    ]);
    const action = actions.get(event.key);
    if (!action) return;
    event.preventDefault(); event.stopPropagation(); action();
  };
  useEffect(() => {
    const listen = (event: KeyboardEvent) => keys.current(event);
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, []);
  const controls: ReactNode = <>
    {many && <div className="live-large-turn" role="group" aria-label="Pictures and films of this item"><Button icon={<Icon icon={ChevronLeft} />} onClick={() => step(-1)}>Previous</Button><Button icon={<Icon icon={ChevronRight} />} onClick={() => step(1)}>Next</Button></div>}
    {entry.type === "image" && <div className="live-large-zoom" role="group" aria-label="Size"><Button aria-label="Smaller" disabled={view.scale === null} onClick={() => zoom(scale / STEP)}><Icon icon={Minus} size={14} /></Button><output aria-label="Shown at">{Math.round(scale * 100)}%</output><Button aria-label="Larger" disabled={scale >= MOST} onClick={() => zoom(scale * STEP)}><Icon icon={Plus} size={14} /></Button>
      <Button aria-pressed={view.scale === null} onClick={() => setView(FITTED)}>Fit</Button><Button aria-pressed={scale === 1} onClick={() => zoom(1)}>Real size</Button></div>}
  </>;
  return <Dialog className="live-large" data-testid="live-large" title={entry.title} description={<span role="status"><span className="sr-only">{entry.title}, </span>{index + 1} of {entries.length}</span>} onClose={close} footer={controls}>
    <div className="live-large-close"><Button icon={<Icon icon={X} />} onClick={close}>Close</Button></div>
    {entry.type === "film" ? <div className="live-large-stage"><LiveAsset item={item} entry={entry} /></div>
      : <PictureStage item={item} entry={entry} view={view} setView={setView} picture={picture} setPicture={setPicture} stage={stage} setStage={setStage} />}
  </Dialog>;
}

type StageProps = { item: LiveItem; entry: LiveEntry; view: View; setView: (next: (now: View) => View) => void; picture: Size; setPicture: (size: Size) => void; stage: Size; setStage: (size: Size) => void };
// WebKit reports a trackpad pinch with its own events, everyone else as a wheel with ctrlKey.
type PinchEvent = Event & { scale: number; clientX: number; clientY: number };
function PictureStage({ item, entry, view, setView, picture, setPicture, stage, setStage }: StageProps) {
  const asset = useAsset(item, entry);
  const host = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; from: Point; start: Point } | null>(null);
  const [dragging, setDragging] = useState(false);
  const fit = fitOf(picture, stage), scale = view.scale ?? fit;
  const spot = (event: { clientX: number; clientY: number }): Point => {
    const box = host.current?.getBoundingClientRect();
    return box ? { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2 } : { x: 0, y: 0 };
  };
  const by = (factor: number, at: Point) => setView(now => zoomTo(now, (now.scale ?? fit) * factor, at, picture, stage));
  const pinch = useRef(1);
  const act = useRef({ by, spot }); act.current = { by, spot };
  useLayoutEffect(() => {
    const node = host.current;
    if (!node) return;
    const measure = () => setStage({ width: node.clientWidth, height: node.clientHeight });
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    // React's own wheel listener is passive and could not keep the page still.
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const lines = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
      act.current.by(Math.exp(-event.deltaY * lines * (event.ctrlKey ? .01 : .002)), act.current.spot(event));
    };
    const pinchStart = (event: Event) => { event.preventDefault(); pinch.current = 1; };
    const pinchMove = (event: Event) => {
      event.preventDefault();
      // SAFETY: gesturechange is WebKit's GestureEvent, which TypeScript has no type for.
      const gesture = event as PinchEvent;
      act.current.by(gesture.scale / pinch.current, act.current.spot(gesture));
      pinch.current = gesture.scale;
    };
    node.addEventListener("wheel", wheel, { passive: false });
    node.addEventListener("gesturestart", pinchStart);
    node.addEventListener("gesturechange", pinchMove);
    return () => { watch.disconnect(); node.removeEventListener("wheel", wheel); node.removeEventListener("gesturestart", pinchStart); node.removeEventListener("gesturechange", pinchMove); };
  }, [setStage, setView]);
  // A window that grew or shrank may have left the picture outside its bounds.
  useEffect(() => setView(now => now.scale === null ? now : zoomTo(now, now.scale, { x: 0, y: 0 }, picture, stage)), [picture, stage, setView]);
  const twice = (event: MouseEvent) => setView(now => now.scale === null ? zoomTo(now, fit < 1 ? 1 : 2, spot(event), picture, stage) : FITTED);
  const down = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || view.scale === null) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, from: { x: event.clientX, y: event.clientY }, start: view };
    setDragging(true);
  };
  const move = (event: PointerEvent) => {
    const held = drag.current;
    if (!held || held.pointer !== event.pointerId) return;
    const to = { x: held.start.x + event.clientX - held.from.x, y: held.start.y + event.clientY - held.from.y };
    setView(now => moveTo(now, to, picture, stage));
  };
  const up = () => { drag.current = null; setDragging(false); };
  const width = picture.width * scale, height = picture.height * scale;
  return <div ref={host} className="live-large-stage" data-zoomed={view.scale !== null} data-dragging={dragging} onDoubleClick={twice} onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up}>
    {asset.url && <img key={entry.id} src={asset.url} alt={entry.title} draggable={false} onLoad={event => setPicture({ width: event.currentTarget.naturalWidth, height: event.currentTarget.naturalHeight })}
      style={{ width, height, left: (stage.width - width) / 2 + view.x, top: (stage.height - height) / 2 + view.y, visibility: picture.width ? undefined : "hidden" }} />}
    {!asset.url && <p role={asset.error ? "alert" : undefined} className="live-large-wait">{asset.error ? "This picture could not open. Close it and try again." : "Loading picture…"}</p>}
  </div>;
}
