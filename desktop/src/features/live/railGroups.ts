import { isActive } from './model';
import { ringItems, type RingItem } from './LiveRing';

export type RailGroup = { project: string; running: RingItem[]; finished: RingItem[] };
export const MOST_FINISHED = 4;
const RECENT_MS = 24 * 60 * 60_000;
/** Nothing new in it: the project is only listed for what it finished in the last day. */
export const nothingNew = (group: RailGroup) => !group.running.length && !group.finished.length;
const startOf = (item: RingItem) => item.startedAt ?? 0;
export const endOf = (item: RingItem) => item.endedAt ?? item.updatedAt ?? 0;
/** What is being made comes first, then what went quiet, then the newest result. */
export function newestFirst<T extends RingItem>(items: T[]) {
  return { running: items.filter(i => i.state === 'running').sort((a, b) => Number(isActive(b)) - Number(isActive(a)) || (b.quietSince ?? 0) - (a.quietSince ?? 0) || startOf(b) - startOf(a)), finished: items.filter(i => i.state !== 'running').sort((a, b) => endOf(b) - endOf(a)) };
}
/** The open project first, the others by their newest thing. Something being made is newer than any result; what went quiet is as old as its last news.
    Under them the projects where all was seen and something in `over` ended within a day. */
export function railGroups(items: RingItem[], open?: string, over: RingItem[] = []): RailGroup[] {
  const rows = ringItems(items);
  const groups = [...new Set(rows.map(i => i.project))].map(project => ({ project, ...newestFirst(rows.filter(i => i.project === project)) }));
  const active = (g: RailGroup) => g.running.length > 0 && isActive(g.running[0]);
  const newest = (g: RailGroup) => active(g) ? startOf(g.running[0]) : Math.max(g.running[0]?.quietSince ?? 0, g.finished.length ? endOf(g.finished[0]) : 0);
  const compare = (a: RailGroup, b: RailGroup) => Number(b.project === open) - Number(a.project === open)
    || Number(active(b)) - Number(active(a))
    || newest(b) - newest(a)
    || a.project.localeCompare(b.project);
  const { finished } = newestFirst(over.filter(i => endOf(i) > Date.now() - RECENT_MS && !groups.some(g => g.project === i.project)));
  return [...groups.sort(compare), ...[...new Set(finished.map(i => i.project))].map(project => ({ project, running: [], finished: [] }))];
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
