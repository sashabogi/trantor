import type { Card } from "../../../shared/api/client";
import type { NeedsYouView } from "../../../shared/api/needsYou";
import { testingQueue, type QueueItem } from "./model";

/** Dashboard uses the same blocking rows as the Inbox; drills stay outside the blocking count. */
export function needsYouQueue(view: NeedsYouView, cards: Card[]): QueueItem[] {
  const blocking = view.needsYou.map(row => {
    const item: QueueItem = {
      key: row.id, inboxKey: row.kind === "ask" ? `message-${row.detail.id}` : row.kind === "intake" ? `intake-${row.detail.session.id}` : row.id,
      kind: row.kind === "hold" ? "hold" : row.kind === "proposal" ? "proposal" : "message",
      project: row.project, title: row.title, seat: row.from, ts: row.ts,
    };
    if (row.kind === "hold") item.hold = row.detail;
    if (row.kind === "proposal") item.proposal = row.detail;
    if (row.kind === "approval") item.card = cards.find(card => card.id === row.detail.id);
    return item;
  });
  return [...blocking, ...testingQueue(cards)];
}
