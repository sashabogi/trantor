import { useCallback, useEffect, useRef, useState, type RefObject, type ReactNode } from "react";
import { LoaderCircle, Pause, Play, Volume2, VolumeX } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import type { Mp4Index } from "./files";
import { inSight, useDocumentVisible } from "./sight";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
export const LIVE_MEDIA_EVENT = "live-media-status";
export const LIVE_PLAY_ERROR_EVENT = "live-play-error";
export type MediaLoad = { loading: boolean; percent: number; index: Mp4Index; error: string; playable: boolean };
const IDLE_LOAD: MediaLoad = { loading: false, percent: 0, index: "unknown", error: "", playable: false };
const retries = new WeakMap<Element, () => void>();
export function registerMediaRetry(node: Element | null, retry: (() => void) | null) {
  if (!node) return;
  if (retry) retries.set(node, retry);
  else retries.delete(node);
}

function indexOf(value: string | null): Mp4Index {
  return value === "front" || value === "end" || value === "none" ? value : "unknown";
}
function readHostLoad(host: HTMLElement | null): MediaLoad {
  const items = [...host?.querySelectorAll("[data-live-media]") ?? []];
  if (!items.length) return IDLE_LOAD;
  let loading = false, playable = false, percentSum = 0, percentCount = 0;
  let index: Mp4Index = "unknown", error = "";
  for (const el of items) {
    const state = el.getAttribute("data-live-media");
    if (state === "loading" || state === "partial") {
      loading = true;
      percentSum += Number(el.getAttribute("data-live-percent") || 0);
      percentCount++;
      const idx = indexOf(el.getAttribute("data-live-index"));
      if (idx === "end" || (idx === "none" && index !== "end") || (idx === "front" && index === "unknown")) index = idx;
    }
    if (state === "partial" || state === "ready") playable = true;
    if (state === "error" && !error) error = el.getAttribute("data-live-error") || "This file could not open.";
  }
  return { loading, playable, percent: percentCount ? Math.floor(percentSum / percentCount) : 0, index, error: playable || loading ? "" : error };
}

export type Player = ReturnType<typeof usePlayer>;
/** One time line for every film and sound inside `host`. The longest one leads; a shorter one waits on its last picture. */
export function usePlayer(host: RefObject<HTMLElement | null>) {
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [error, setError] = useState("");
  const [load, setLoad] = useState<MediaLoad>(IDLE_LOAD);
  const starting = useRef(false);
  const nodes = useCallback(() => [...host.current?.querySelectorAll<HTMLMediaElement>("video, audio") ?? []], [host]);
  const span = (node: HTMLMediaElement) => Number.isFinite(node.duration) ? node.duration : 0;
  const lead = () => nodes().sort((a, b) => span(b) - span(a))[0];
  const seek = (to: number) => { setTime(to); for (const node of nodes()) { delete node.dataset.liveExchanging; node.currentTime = Math.min(to, span(node) || to); } };
  const pause = useCallback(() => {
    for (const node of nodes()) { node.dataset.liveWantPlay = "0"; delete node.dataset.liveExchanging; node.pause(); }
    setPlaying(false);
  }, [nodes]);
  const visible = useDocumentVisible();
  // It keeps its time and waits for a press: a film must not go on by itself when the window comes back.
  useEffect(() => { if (!visible) pause(); }, [visible, pause]);
  useEffect(() => {
    const root = host.current;
    if (!root) return;
    const sync = () => {
      const next = readHostLoad(root);
      setLoad(prev => prev.loading === next.loading && prev.percent === next.percent && prev.index === next.index && prev.error === next.error && prev.playable === next.playable ? prev : next);
      if (!nodes().length) { setLength(0); setTime(0); setPlaying(false); }
    };
    const onPlayError = () => { pause(); if (inSight()) setError("It could not play. Press play again."); };
    sync();
    root.addEventListener(LIVE_MEDIA_EVENT, sync);
    root.addEventListener(LIVE_PLAY_ERROR_EVENT, onPlayError);
    const watch = new MutationObserver(sync);
    watch.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-live-media", "data-live-percent", "data-live-index", "data-live-error"] });
    return () => { root.removeEventListener(LIVE_MEDIA_EVENT, sync); root.removeEventListener(LIVE_PLAY_ERROR_EVENT, onPlayError); watch.disconnect(); };
  }, [host, nodes, pause]);
  const retry = () => {
    for (const el of host.current?.querySelectorAll('[data-live-media="error"]') ?? []) retries.get(el)?.();
  };
  const toggle = async () => {
    const first = lead();
    if (!first || starting.current) return;
    if (playing) return pause();
    setError(""); starting.current = true;
    const from = span(first) && first.currentTime >= span(first) - .05 ? 0 : first.currentTime;
    seek(from);
    const targets = nodes().filter(node => !span(node) || from < span(node));
    const before = targets.map(node => ({ node, src: node.getAttribute("src") }));
    for (const node of targets) node.dataset.liveWantPlay = "1";
    try {
      await Promise.all(targets.map(node => node.play()));
      if (inSight()) setPlaying(true);
      else pause();
    } catch {
      const exchanged = before.some(({ node, src }) => node.getAttribute("src") !== src || node.dataset.liveExchanging === "1");
      if (exchanged && inSight()) setPlaying(true);
      else { pause(); if (inSight()) setError("It could not play. Press play again."); }
    } finally { starting.current = false; }
  };
  const follow = (target: EventTarget) => {
    const first = lead();
    if (target !== first || first.dataset.liveExchanging === "1") return;
    setTime(first.currentTime);
    for (const other of nodes()) if (other !== first && first.currentTime < span(other) && Math.abs(other.currentTime - first.currentTime) > .15) other.currentTime = first.currentTime;
  };
  const measure = () => {
    const first = lead();
    if (!first) return;
    setLength(span(first));
    if (first.dataset.liveExchanging !== "1") setTime(first.currentTime);
  };
  const ended = (target: EventTarget) => {
    const first = lead();
    if (target === first && first.dataset.liveExchanging !== "1") pause();
  };
  return { playing, time, length, error, load, retry, seek, pause, toggle, measure, nodes,
    events: { onTimeUpdate: (e: { target: EventTarget }) => follow(e.target), onEnded: (e: { target: EventTarget }) => ended(e.target), onLoadedMetadata: measure, onDurationChange: measure } };
}
export function PlayBar({ player, name, quiet, children }: { player: Player; name: string; quiet?: { muted: boolean; change: (muted: boolean) => void }; children?: ReactNode }) {
  const { playing, time, length, error, load, seek, toggle } = player;
  if (!length && !load.playable && load.error) return null;
  if (!length && !load.playable && load.loading) {
    return <div className="live-playbar live-playbar-load" role="status" aria-label={`Loading ${name}`}>
      <Icon icon={LoaderCircle} size={16} className="live-spin" />
      <span className="live-playbar-text">Loading… {load.percent}%</span>
      <progress value={load.percent} max={100} aria-label={`Loading ${name}`} />
      {load.index === "end" && <small>Index at the end — plays when loaded</small>}
      {load.index === "none" && <small>Plays when loaded</small>}
    </div>;
  }
  return <div className="live-playbar" role="group" aria-label={`Player for ${name}`}><button className="live-play" aria-label={playing ? "Pause" : "Play"} disabled={!length} onClick={() => void toggle()}><Icon icon={playing ? Pause : Play} size={16} fill="currentColor" /></button>
    <span>{clock(time)}</span><input type="range" aria-label="Time" aria-valuetext={`${clock(time)} of ${clock(length)}`} min="0" max={length || 1} step="0.01" value={Math.min(time, length || 1)} disabled={!length} onChange={e => seek(Number(e.target.value))} /><span>{clock(length)}</span>
    {load.loading && <small className="live-playbar-more" role="status">Loading {load.percent}%</small>}
    {quiet && <button className="live-quiet" aria-label={quiet.muted ? "Turn the sound on" : "Turn the sound off"} onClick={() => quiet.change(!quiet.muted)}><Icon icon={quiet.muted ? VolumeX : Volume2} size={16} /></button>}
    {children}{error && <p role="alert">{error}</p>}</div>;
}
