import { useRef, useState, type ReactNode } from "react";
import { LiveAsset } from "./LiveAsset";
import { displayEntries, timeOf, type LiveItem } from "./model";
import type { LiveActions } from "./LivePanel";
export function LiveMedia({ item, actions, onCompare, footer }: { item: LiveItem; actions: LiveActions; onCompare: () => void; footer: (extra: ReactNode) => ReactNode }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [compare, setCompare] = useState(false);
  const [error, setError] = useState("");
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const host = useRef<HTMLDivElement>(null);
  const entries = displayEntries(item).slice().reverse();
  const pair = entries.filter(e => selected.includes(e.id));
  const media = () => [...host.current?.querySelectorAll<HTMLMediaElement>("video, audio") ?? []];
  const play = async () => {
    const nodes = media();
    if (playing) nodes.forEach(node => node.pause());
    else { try { const time = nodes[0]?.currentTime || 0; nodes.forEach(node => { node.currentTime = time; }); await Promise.all(nodes.map(node => node.play())); } catch { nodes.forEach(node => node.pause()); setError("Playback could not start. Try the play button again."); return; } }
    setPlaying(!playing);
  };
  const length = () => Math.min(...media().map(node => Number.isFinite(node.duration) ? node.duration : Infinity));
  const stop = () => { media().forEach(node => node.pause()); setPlaying(false); };
  const follow = (target: EventTarget) => {
    const nodes = media(), first = nodes[0], duration = length();
    if (target !== first || !Number.isFinite(duration) || !duration) return;
    setPosition(first.currentTime / duration);
    if (first.currentTime >= duration) { stop(); return; }
    for (const other of nodes.slice(1)) if (Math.abs(other.currentTime - first.currentTime) > .15) other.currentTime = first.currentTime;
  };
  const seek = (value: number) => { const duration = length(); if (!Number.isFinite(duration)) return; setPosition(value); media().forEach(node => { node.currentTime = value * duration; }); };
  const choose = async (title: string) => { try { await actions.send(`Keep this one: ${title}`); } catch (e) { setError(String(e)); } };
  if (compare) return <div className="live-media-body"><div ref={host} className="live-compare" onTimeUpdate={e => follow(e.target)} onEnded={stop}><button className="live-quiet" onClick={() => { media().forEach(node => node.pause()); setCompare(false); setPlaying(false); }}>‹ Everything in {item.title}</button><h3>Which one?</h3><div className="live-pair">{pair.map(entry => <figure key={entry.id}><LiveAsset item={item} entry={entry} controls={false} /><figcaption><strong>{entry.title}</strong><button onClick={() => void choose(entry.title)}>Keep this one</button></figcaption></figure>)}</div>
    {pair.some(e => e.type === "film" || e.type === "sound") && <div className="live-together"><button onClick={() => void play()}>{playing ? "Pause both" : "Play both"}</button><label>Both together <input type="range" min="0" max="1" step="0.001" value={position} onChange={e => seek(Number(e.target.value))} /></label></div>}{error && <p role="alert">{error}</p>}</div>{footer(null)}</div>;
  const groups = [["film", "Films"], ["sound", "Sounds"], ["image", "Pictures"], ["model", "Models"]] as const;
  return <div className="live-media-body"><div className="live-arrivals">{groups.map(([type, label]) => {
    const group = entries.filter(e => e.type === type);
    return group.length ? <section key={type}><h3>{label}</h3><div className={`live-media-grid live-media-${type}`}>{group.map(entry => <article key={entry.id}><LiveAsset item={item} entry={entry} /><div><strong>{entry.title}</strong><small>{timeOf(entry.at)}</small><label><input type="checkbox" checked={selected.includes(entry.id)} disabled={selected.length === 2 && !selected.includes(entry.id)} onChange={e => setSelected(ids => e.target.checked ? [...ids, entry.id] : ids.filter(id => id !== entry.id))} /> Compare</label></div></article>)}</div></section> : null;
  })}</div>{footer(<button className="live-primary" disabled={selected.length !== 2} onClick={() => { setCompare(true); onCompare(); }}>Compare the two</button>)}</div>;
}
