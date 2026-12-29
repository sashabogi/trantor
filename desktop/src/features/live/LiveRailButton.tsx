import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Box, Film, Globe, TrendingUp } from 'lucide-react';
import { Icon } from '../../v2/ui/Icon';
import { LiveRing, liveLabel, ringItems, type RingItem } from './LiveRing';
import { LiveRailPreview } from './LiveRailPreview';

export function LiveRailButton({ items, expanded, onOpen, base }: { items: RingItem[]; expanded: boolean; onOpen: (item: RingItem) => void; base?: string }) {
  const rows = ringItems(items), id = useId();
  const button = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null);
  const [pinned, setPinned] = useState(false);
  const cancel = () => { if (timer.current) clearTimeout(timer.current); };
  const close = () => { cancel(); setPosition(null); setPinned(false); };
  const show = (focus = false) => {
    cancel();
    const rect = button.current?.getBoundingClientRect();
    if (!rect) return;
    setPosition({ left: Math.max(12, Math.min(rect.right + 8, window.innerWidth - 354)), top: Math.max(12, Math.min(rect.top, window.innerHeight - Math.min(480, 50 + rows.length * 78))) });
    if (focus) { setPinned(true); timer.current = setTimeout(() => list.current?.querySelector('button')?.focus(), 0); }
  };
  const leave = () => { if (!pinned) { cancel(); timer.current = setTimeout(close, 180); } };
  useEffect(() => {
    if (!position) return;
    const outside = (event: PointerEvent) => { if (event.target instanceof Node && !button.current?.contains(event.target) && !list.current?.contains(event.target)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { close(); button.current?.focus(); } };
    document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); };
  }, [position]);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  useEffect(() => { if (!rows.length) close(); }, [rows.length]);
  if (!rows.length) return null;
  return <div className="live-rail-control" onPointerEnter={() => show()} onPointerLeave={leave}>
    <button ref={button} className="live-rail-button" data-expanded={expanded} aria-label={`Live: ${liveLabel(rows)}`} aria-expanded={!!position} aria-controls={position ? id : undefined}
      onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); show(true); } }}
      onBlur={event => { if (!list.current?.contains(event.relatedTarget)) leave(); }}
      onClick={() => { if (rows.length === 1) { close(); onOpen(rows[0]); } else show(true); }}>
      <LiveRing items={rows} pulseScope="rail" />{expanded && <><span>Live</span><span className="live-rail-count">{rows.length}</span></>}
    </button>
    {position && createPortal(<div ref={list} id={id} role="region" aria-label="Live items" className="live-rail-list" style={position}
      onPointerEnter={cancel} onPointerLeave={leave} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== button.current) close(); }}>
      <h2>{rows.filter(i => i.state === 'running').length} being made · {rows.filter(i => i.state !== 'running').length} unseen</h2>
      {rows.map(item => <button key={`${item.project}:${item.id}`} onClick={() => { close(); onOpen(item); }} aria-label={liveLabel([item])}>
        <LiveRailPreview item={item} base={base} />
        <span className="live-rail-info"><strong>{item.title}</strong><small>{item.state === 'running' ? item.progress === null ? item.step || 'Being made' : `${Math.round(item.progress * 100)}%${item.step ? ` · ${item.step}` : ''}` : item.state === 'done' ? 'Finished' : 'Stopped'}</small><small>{item.project}</small></span>
        <LiveRing items={[item]} size={32} pulseScope="list"><Icon icon={item.kind === 'model' ? Box : item.kind === 'media' ? Film : item.kind === 'page' ? Globe : TrendingUp} size={16} /></LiveRing>
      </button>)}
    </div>, document.body)}
  </div>;
}
