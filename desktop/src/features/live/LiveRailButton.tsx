import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { LiveRing, liveLabel, ringItems, type RingItem } from './LiveRing';
import { createLiveApi } from './api';
import { record } from './model';
import { LiveRailList } from './LiveRailList';
import { railGroups } from './railGroups';

/** A few at a time: the hub tells every window about each one. */
async function markSeen(base: string | undefined, items: RingItem[]) {
  if (!base) throw new Error('No hub.');
  const api = createLiveApi(base), left = [...items];
  let failed = false;
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let item = left.shift(); item; item = left.shift()) {
      try { if (record(await api.seen(item.project, item.id, item.rev)).ok !== true) failed = true; } catch { failed = true; }
    }
  }));
  if (failed) throw new Error('Some items were not marked.');
}

/** What ended lately, seen or not. Asked again when a thing comes, ends or is seen, and when the list opens. */
function useFinished(base: string | undefined, items: RingItem[], open: boolean) {
  const [held, setHeld] = useState<{ base?: string; rows: RingItem[] }>({ rows: [] });
  const news = items.map(i => `${i.project}:${i.id}:${i.state}:${i.seen === true}`).join('|');
  useEffect(() => {
    if (!base) return;
    let alive = true;
    void createLiveApi(base).finished(100).then(rows => { if (alive) setHeld({ base, rows: rows ?? [] }); }).catch(() => { /* What was read before stays. */ });
    return () => { alive = false; };
  }, [base, news, open]);
  return held.base === base ? held.rows : [];
}

type Props = { items: RingItem[]; expanded: boolean; onOpen: (item: RingItem) => void; onProject?: (project: string, all?: boolean) => void; project?: string; base?: string };
export function LiveRailButton({ items, expanded, onOpen, onProject = () => {}, project, base }: Props) {
  const rows = ringItems(items), id = useId();
  const button = useRef<HTMLButtonElement>(null), list = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [position, setPosition] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  const [pinned, setPinned] = useState(false);
  const groups = railGroups(items, project, useFinished(base, items, !!position)), nothing = !groups.length;
  const cancel = () => { if (timer.current) clearTimeout(timer.current); };
  const close = () => { cancel(); setPosition(null); setPinned(false); };
  const show = (focus = false) => {
    cancel();
    const rect = button.current?.getBoundingClientRect();
    if (!rect) return;
    const top = Math.max(12, Math.min(rect.top, window.innerHeight - 360));
    setPosition({ left: Math.max(12, Math.min(rect.right + 8, window.innerWidth - 372)), top, maxHeight: Math.min(760, window.innerHeight - top - 12) });
    if (focus) { setPinned(true); timer.current = setTimeout(() => (list.current?.querySelector<HTMLElement>('.live-rail-open') ?? list.current?.querySelector<HTMLElement>('.live-rail-fold'))?.focus(), 0); }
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
  useEffect(() => { if (nothing) close(); }, [nothing]);
  if (nothing) return null;
  return <div className="live-rail-control" onPointerEnter={() => show()} onPointerLeave={leave}>
    <button ref={button} className="live-rail-button" data-expanded={expanded} aria-label={`Live: ${liveLabel(rows) || 'nothing new'}`} aria-expanded={!!position} aria-controls={position ? id : undefined}
      onKeyDown={event => { if (event.key === 'ArrowDown') { event.preventDefault(); show(true); } }}
      onBlur={event => { if (!list.current?.contains(event.relatedTarget)) leave(); }}
      onClick={() => { if (rows.length === 1) { close(); onOpen(rows[0]); } else show(true); }}>
      <LiveRing items={rows} pulseScope="rail" />{expanded && <><span>Live</span>{rows.length > 0 && <span className="live-rail-count">{rows.length}</span>}</>}
    </button>
    {position && createPortal(<div ref={list} id={id} role="region" aria-label="Live items" className="live-rail-list" style={position} tabIndex={-1}
      onPointerEnter={cancel} onPointerLeave={leave} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget) && event.relatedTarget !== button.current) close(); }}>
      <LiveRailList groups={groups} base={base} actions={{ open: item => { close(); onOpen(item); }, project: (name, all) => { close(); onProject(name, all); },
        // The pressed button goes with its row, so the list itself keeps the focus.
        seen: rows => { list.current?.focus({ preventScroll: true }); return markSeen(base, rows); } }} />
    </div>, document.body)}
  </div>;
}
