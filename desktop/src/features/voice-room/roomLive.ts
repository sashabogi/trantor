import type { LiveApi } from "../live/api";
import { parseItems, record, type LiveItem } from "../live/model";

const MOST_OVER = 20;
const MOST_RUNNING = 8;
const same = (a: LiveItem, b: LiveItem) => a.project === b.project && a.id === b.id;

/** The short list says what runs, but not when it last changed nor whether it waits. The hub says both where a thing is over, and on the thing itself. */
export async function readRoomLive(api: Pick<LiveApi, "all" | "finished" | "item">): Promise<LiveItem[]> {
  const [all, over] = await Promise.all([api.all({ unseen: true }), api.finished(MOST_OVER)]);
  const items = record(all).items, rows = Array.isArray(items) ? parseItems(items.map(row => ({ kind: "job", ...record(row) }))) : [];
  const running = rows.filter(row => row.state === "running").sort((a, b) => b.startedAt - a.startedAt).slice(0, MOST_RUNNING);
  // One that can't be read stays as the short list has it: without a time.
  const whole = await Promise.all(running.map(row => api.item(row.project, row.id).then(item => item ?? row, () => row)));
  const done = over ?? rows.filter(row => row.state !== "running");
  return [...whole, ...done.filter(row => !whole.some(item => same(item, row)))];
}
