import { useState } from 'react';
import { ChevronRight, X } from 'lucide-react';
import { Icon } from '../../v2/ui/Icon';
import { ProjectTile } from '../../v2/ui/ProjectTile';
import { liveLabel, LiveRing, type RingItem } from './LiveRing';
import { isActive, quietText } from './model';
import { iconOf, LiveRailPreview } from './LiveRailPreview';
import { age, endOf, MOST_FINISHED, type RailGroup } from './railGroups';

export type LiveRailActions = { open: (item: RingItem) => void; project: (project: string) => void; seen: (items: RingItem[]) => Promise<void> };
function stateOf(item: RingItem) {
  if (item.state !== 'running') return `${item.state === 'done' ? 'Finished' : 'Stopped'} · ${age(endOf(item))}`;
  if (quietText(item)) return quietText(item);
  const parts = [item.progress === null ? '' : `${Math.round(item.progress * 100)}%`, item.step ?? ''].filter(Boolean);
  return [parts.length ? parts.join(' · ') : 'Being made', item.startedAt ? age(item.startedAt) : ''].filter(Boolean).join(' · ');
}
function Row({ item, base, open, seen }: { item: RingItem; base?: string; open: () => void; seen: () => void }) {
  return <li className="live-rail-row">
    <button className="live-rail-open" onClick={open} title={item.title} aria-label={`${liveLabel([item])}, ${stateOf(item)}`}>
      <LiveRailPreview item={item} base={base} />
      <span className="live-rail-info"><strong>{item.title}</strong><small>{stateOf(item)}</small></span>
      <LiveRing items={[item]} size={28} pulseScope="list"><Icon icon={iconOf(item)} size={14} /></LiveRing>
    </button>
    {item.state !== 'running' && <button className="live-rail-cross" aria-label={`Mark ${item.title} as seen`} title="Mark as seen" onClick={seen}><Icon icon={X} size={14} /></button>}
  </li>;
}
export function LiveRailList({ groups, base, actions }: { groups: RailGroup[]; base?: string; actions: LiveRailActions }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mark = async (items: RingItem[]) => {
    setBusy(true); setError('');
    try { await actions.seen(items); } catch { setError(items.length > 1 ? 'Not all could be marked. Try again.' : 'This could not be marked. Try again.'); } finally { setBusy(false); }
  };
  const finished = groups.flatMap(g => g.finished), running = groups.flatMap(g => g.running), active = running.filter(isActive).length, quiet = running.length - active;
  return <>
    <header className="live-rail-head"><h2>{[active && `${active} being made`, quiet && `${quiet} quiet`, finished.length && `${finished.length} unseen`].filter(Boolean).join(' · ')}</h2>
      {groups.length > 1 && finished.length > 0 && <button className="live-rail-mark" disabled={busy} onClick={() => void mark(finished)}>Mark everything as seen</button>}</header>
    {error && <p role="alert" className="live-rail-error">{error}</p>}
    {groups.map(group => <section key={group.project} aria-label={group.project}>
      <header className="live-rail-group"><ProjectTile name={group.project} size={18} /><h3 title={group.project}>{group.project}</h3>
        {group.finished.length > 0 && <button className="live-rail-mark" aria-label={`Mark all of ${group.project} as seen`} disabled={busy} onClick={() => void mark(group.finished)}>Mark all as seen</button>}</header>
      <ul>{[...group.running, ...group.finished.slice(0, MOST_FINISHED)].map(item => <Row key={item.id} item={item} base={base} open={() => actions.open(item)} seen={() => void mark([item])} />)}</ul>
      {group.finished.length > MOST_FINISHED && <button className="live-rail-more" aria-label={`${group.finished.length - MOST_FINISHED} more in ${group.project}`} onClick={() => actions.project(group.project)}>{group.finished.length - MOST_FINISHED} more <Icon icon={ChevronRight} size={12} /></button>}
    </section>)}
  </>;
}
