import { useEffect, useRef, useState, type RefObject, type ReactNode } from "react";
import { Pause, Play, Volume2, VolumeX } from "lucide-react";
import { Icon } from "../../v2/ui/Icon";
import { inSight, useDocumentVisible } from "./sight";

const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
export type Player = ReturnType<typeof usePlayer>;
/** One time line for every film and sound inside `host`. The longest one leads; a shorter one waits on its last picture. */
export function usePlayer(host: RefObject<HTMLElement | null>) {
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [error, setError] = useState("");
  const starting = useRef(false);
  const nodes = () => [...host.current?.querySelectorAll<HTMLMediaElement>("video, audio") ?? []];
  const span = (node: HTMLMediaElement) => Number.isFinite(node.duration) ? node.duration : 0;
  const lead = () => nodes().sort((a, b) => span(b) - span(a))[0];
  const seek = (to: number) => { setTime(to); for (const node of nodes()) node.currentTime = Math.min(to, span(node) || to); };
  const pause = () => { nodes().forEach(node => node.pause()); setPlaying(false); };
  const visible = useDocumentVisible();
  // It keeps its time and waits for a press: a film must not go on by itself when the window comes back.
  useEffect(() => { if (!visible) pause(); }, [visible]);
  const toggle = async () => {
    const first = lead();
    if (!first || starting.current) return;
    if (playing) return pause();
    setError(""); starting.current = true;
    const from = span(first) && first.currentTime >= span(first) - .05 ? 0 : first.currentTime;
    seek(from);
    try { await Promise.all(nodes().filter(node => !span(node) || from < span(node)).map(node => node.play())); if (inSight()) setPlaying(true); else pause(); }
    catch { pause(); if (inSight()) setError("It could not play. Press play again."); } finally { starting.current = false; }
  };
  const follow = (target: EventTarget) => {
    const first = lead();
    if (target !== first) return;
    setTime(first.currentTime);
    for (const other of nodes()) if (other !== first && first.currentTime < span(other) && Math.abs(other.currentTime - first.currentTime) > .15) other.currentTime = first.currentTime;
  };
  const measure = () => { const first = lead(); if (first) { setLength(span(first)); setTime(first.currentTime); } };
  const ended = (target: EventTarget) => { if (target === lead()) pause(); };
  return { playing, time, length, error, seek, pause, toggle, measure, nodes,
    events: { onTimeUpdate: (e: { target: EventTarget }) => follow(e.target), onEnded: (e: { target: EventTarget }) => ended(e.target), onLoadedMetadata: measure, onDurationChange: measure } };
}
export function PlayBar({ player, name, quiet, children }: { player: Player; name: string; quiet?: { muted: boolean; change: (muted: boolean) => void }; children?: ReactNode }) {
  const { playing, time, length, error, seek, toggle } = player;
  return <div className="live-playbar" role="group" aria-label={`Player for ${name}`}><button className="live-play" aria-label={playing ? "Pause" : "Play"} disabled={!length} onClick={() => void toggle()}><Icon icon={playing ? Pause : Play} size={16} fill="currentColor" /></button>
    <span>{clock(time)}</span><input type="range" aria-label="Time" aria-valuetext={`${clock(time)} of ${clock(length)}`} min="0" max={length || 1} step="0.01" value={Math.min(time, length || 1)} disabled={!length} onChange={e => seek(Number(e.target.value))} /><span>{clock(length)}</span>
    {quiet && <button className="live-quiet" aria-label={quiet.muted ? "Turn the sound on" : "Turn the sound off"} onClick={() => quiet.change(!quiet.muted)}><Icon icon={quiet.muted ? VolumeX : Volume2} size={16} /></button>}
    {children}{error && <p role="alert">{error}</p>}</div>;
}
