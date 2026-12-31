import { useEffect, useState, type ReactNode } from 'react';
import { Eye, Check, CircleAlert } from 'lucide-react';
import { Icon, iconSize } from '../../v2/ui/Icon';
import { isActive, quietText, type LiveItem } from './model';
import './liveRing.css';

export type RingItem = Pick<LiveItem, 'id' | 'project' | 'title' | 'state' | 'progress'> & Partial<Pick<LiveItem, 'kind' | 'step' | 'seen' | 'rev' | 'startedAt' | 'updatedAt' | 'endedAt' | 'entries' | 'quietSince' | 'putAway'>>;
export const ringItems = <T extends RingItem>(items: T[]) => items.filter(i => !i.putAway && (i.state === 'running' || !i.seen));
export const liveLabel = (items: RingItem[]) => items.map(i => `${i.title}, ${i.project}, ${i.state === 'done' ? 'finished, unseen' : i.state === 'stopped' ? 'stopped, unseen' : quietText(i) ? quietText(i).toLowerCase() : i.progress === null ? 'being made, progress unknown' : `${Math.round(i.progress * 100)}%`}`).join('; ');
const pulsed = new Set<string>();
function arc(start: number, sweep: number) {
  const point = (degrees: number) => { const radians = (degrees - 90) * Math.PI / 180; return `${20 + 17 * Math.cos(radians)} ${20 + 17 * Math.sin(radians)}`; };
  return `M ${point(start)} A 17 17 0 ${sweep > 180 ? 1 : 0} 1 ${point(start + sweep)}`;
}
export function LiveRing({ items, size = 30, children, pulseScope = 'default' }: { items: RingItem[]; size?: number; children?: ReactNode; pulseScope?: string }) {
  const rows = ringItems(items);
  const [pulses, setPulses] = useState<string[]>([]);
  const done = rows.filter(i => i.state === 'done').map(i => `${pulseScope}:${i.project}:${i.id}:${i.rev ?? i.endedAt ?? ''}`).join('|');
  useEffect(() => {
    const fresh = done.split('|').filter(key => key && !pulsed.has(key));
    fresh.forEach(key => pulsed.add(key));
    while (pulsed.size > 500) pulsed.delete(pulsed.values().next().value!);
    setPulses(fresh);
  }, [done]);
  const aggregate = rows.length >= 5;
  const state = rows.some(i => i.state === 'running') ? 'running' : rows.some(i => i.state === 'stopped') ? 'stopped' : 'done';
  const pieces: RingItem[] = aggregate ? [{ ...rows[0], id: 'aggregate', state, progress: null, quietSince: rows.some(isActive) ? null : rows.find(i => i.quietSince)?.quietSince }] : rows;
  const whole = pieces.length === 1;
  return <span className="live-ring" style={{ width: size, height: size }} aria-hidden="true">
    <svg viewBox="0 0 40 40" fill="none">{pieces.map((item, index) => {
      const unknown = item.progress === null && item.state !== 'done';
      const progress = item.state === 'done' ? 1 : item.progress;
      const segment = whole ? { d: arc(.01, 359.98) } : { d: arc(index * 360 / pieces.length + 7, 360 / pieces.length - 14) };
      const pulse = item.state === 'done' && (aggregate ? pulses.length > 0 : pulses.includes(`${pulseScope}:${item.project}:${item.id}:${item.rev ?? item.endedAt ?? ''}`));
      return <g key={`${item.project}:${item.id}:${aggregate ? done : item.rev}`} data-ring-piece data-state={item.state} data-unknown={unknown} data-quiet={item.state === 'running' && !isActive(item) || undefined} data-progress={progress ?? undefined} className={pulse ? 'live-ring-pulse' : ''}>
        <path {...segment} pathLength="100" className="live-ring-track" />
        <path {...segment} pathLength="100" className={unknown ? 'live-ring-unknown' : 'live-ring-fill'} strokeDasharray={unknown ? '1 9' : `${(progress ?? 0) * 100} 100`} />
        {unknown && isActive(item) && <path {...segment} pathLength="100" className="live-ring-light" strokeDasharray="8 92" />}
      </g>;
    })}</svg>
    <span className="live-ring-icon">{children ?? <Icon icon={Eye} size={iconSize(size * .51)} />}</span>
    {rows.length > 0 && state !== 'running' && <span className="live-ring-result" data-state={state}><Icon icon={state === 'done' ? Check : CircleAlert} size={12} /></span>}
  </span>;
}
