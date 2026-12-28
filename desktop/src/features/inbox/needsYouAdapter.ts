import type { Card } from "../../shared/api/client";
import { approvalCard, type NeedsYouView } from "../../shared/api/needsYou";
import { type InboxItem, type InboxModelInput, makeInboxItems } from "./needsYou";

/** Only translate the hub's selected rows. Never run the legacy selection rule on this list. */
export function needsYouInbox(view: NeedsYouView, cards: readonly Card[]): InboxItem[] {
  return view.needsYou.flatMap((row): InboxItem[] | InboxItem => {
    const base = { key: row.id, ts: row.ts, from: row.from, project: row.project, title: row.title,
      unblocks: 1, unblockLabel: "Waiting on your answer", authoritative: true };
    switch (row.kind) {
      case "ask": return { ...base, key: `message-${row.detail.id}`, kind: "question", message: row.detail, stale: { stale: false } };
      case "hold": return { ...base, kind: "collision", hold: row.detail, unblocks: 2, unblockLabel: "Holding 2 seats until you pick" };
      case "proposal": return { ...base, kind: "proposal", proposal: row.detail };
      case "approval": return { ...base, kind: "capture", pending: [], waiting: [approvalCard(row, cards)], unblockLabel: `Approve #${row.detail.id}` };
      case "intake": return { ...base, key: `intake-${row.detail.session.id}`, kind: "capture", pending: row.detail.tickets, waiting: [],
        unblocks: row.detail.count, unblockLabel: row.detail.session.title || row.detail.tickets[0]?.title || row.title };
      case "question": case "terminal": return { ...base, kind: "chat", chat: row };
      // A newer hub may list a kind this app doesn't know yet.
      default: return [];
    }
  });
}

export function inboxFromReading(view: NeedsYouView | null, input: InboxModelInput): InboxItem[] {
  if (!view) return makeInboxItems(input);
  // Keep historical mail available in Stale/Answered without adding to the hub's blocking count.
  const current = needsYouInbox(view, input.cards);
  const keys = new Set(current.map(row => row.key));
  const archive = makeInboxItems(input).filter(row => !keys.has(row.key)).map(row => ({ ...row, archive: true }));
  return [...current, ...archive];
}
