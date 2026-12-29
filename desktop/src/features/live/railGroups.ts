import { ringItems, type RingItem } from './LiveRing';

export type RailGroup = { project: string; running: RingItem[]; finished: RingItem[] };
export const MOST_FINISHED = 4;
const startOf = (item: RingItem) => item.startedAt ?? 0;
export const endOf = (item: RingItem) => item.endedAt ?? item.updatedAt ?? 0;
/** What is being made comes first, then the newest result. */
export function newestFirst<T extends RingItem>(items: T[]) {
  return { running: items.filter(i => i.state === 'running').sort((a, b) => startOf(b) - startOf(a)), finished: items.filter(i => i.state !== 'running').sort((a, b) => endOf(b) - endOf(a)) };
}
/** The open project first, the others by their newest thing. Something being made is newer than any result. */
export function railGroups(items: RingItem[], open?: string): RailGroup[] {
  const rows = ringItems(items);
  const groups = [...new Set(rows.map(i => i.project))].map(project => ({ project, ...newestFirst(rows.filter(i => i.project === project)) }));
  const compare = (a: RailGroup, b: RailGroup) => Number(b.project === open) - Number(a.project === open)
    || Number(b.running.length > 0) - Number(a.running.length > 0)
    || (a.running.length ? startOf(b.running[0]) - startOf(a.running[0]) : endOf(b.finished[0]) - endOf(a.finished[0]))
    || a.project.localeCompare(b.project);
  return groups.sort(compare);
}
/** "12 min", "2 h", "yesterday". */
export function age(at: number, now = Date.now()) {
  const minutes = Math.floor((now - at) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60), today = new Date(now).toDateString() === new Date(at).toDateString();
  if (today || hours < 12) return `${hours} h`;
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  return yesterday.toDateString() === new Date(at).toDateString() ? 'yesterday' : `${Math.max(2, Math.round(hours / 24))} days`;
}
