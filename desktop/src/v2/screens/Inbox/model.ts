import type { Card, Message, Peer } from "../../../shared/api/client";
import { attentionOf, latestCardForSeat, sortByAttention, type Attention } from "../../../shared/attention";
import { ONLINE_MS } from "../../../shared/presence";
import { hasAnswered, hasSeen } from "../../../shared/seen";
import { asksSomething, isAnswered, isDeliveryMessage, isStale, waitsOnYou, type InboxItem } from "../../../features/inbox/needsYou";

// The items and the needs-you rule live one layer down (features/inbox/needsYou) so the shared seat
// ranking can read them without importing a screen model; this module stays their public path.
export * from "../../../features/inbox/needsYou";

export type InboxFilter = "needs" | "tickets" | "try" | "questions" | "proposals" | "collisions" | "stale" | "answered";
export type InboxSort = "ranked" | "newest" | "project";

function peerOnline(peer: Peer | undefined, now: number): boolean {
  if (!peer) return false;
  if (peer.online === false) return false;
  if (peer.online === true) return true;
  if (peer.lastSeen != null) return now - peer.lastSeen <= ONLINE_MS;
  return false;
}

function citedCardStatus(message: Message, cards: readonly Card[]): string | undefined {
  const refs = message.refs ?? [];
  if (!refs.length) return undefined;
  const cited = cards.filter(c => refs.includes(c.id));
  if (!cited.length) return undefined;
  const urgent = cited.find(c => c.status === "blocked" || c.status === "failed");
  if (urgent) return urgent.status;
  if (cited.some(c => c.status === "doing")) return "doing";
  const finished = cited.find(c => c.status === "testing" || c.status === "done");
  return finished?.status;
}

export type InboxRankOptions = {
  seenAt?: (session: string) => number | null;
  now?: number;
};

/** Classify an Inbox item using the shared attention rank (`needs-you` > `done` > `working` > `idle`). */
export function inboxItemAttention(
  item: InboxItem,
  peers: readonly Peer[] = [],
  cards: readonly Card[] = [],
  opts: InboxRankOptions = {},
): Attention {
  const now = opts.now ?? Date.now();
  if (item.kind === "collision") {
    return attentionOf({ pendingHold: true, ts: item.ts, now });
  }
  if (item.kind === "chat") return attentionOf({ pendingAsk: true, ts: item.ts, now });
  if (item.kind === "proposal" || item.kind === "capture") {
    return attentionOf({ pendingProposal: true, ts: item.ts, now });
  }
  const peer = peers.reduce<Peer | undefined>((best, p) => {
    if (p.session !== item.from) return best;
    return !best || (p.lastSeen ?? 0) >= (best.lastSeen ?? 0) ? p : best;
  }, undefined);
  const online = peerOnline(peer, now);
  const msgKind = (item.message.kind ?? "").trim().toLowerCase();
  const isDelivery = isDeliveryMessage(item.message);
  const pendingAsk = !item.stale.stale
    && !hasAnswered(item.message.id)
    && !isDelivery
    && msgKind !== "status"
    && (msgKind === "ask" || (item.message.text.includes("?") && asksSomething(item.message)));
  const cardStatus = citedCardStatus(item.message, cards)
    ?? latestCardForSeat(cards, item.from, { agent: item.from.split(":")[0], now })?.status;
  return attentionOf({
    status: peer?.status,
    online,
    pendingAsk,
    cardStatus,
    turnState: isDelivery ? "done" : undefined,
    unseenOutput: isDelivery ? !hasSeen(item.message.id) : undefined,
    seenAt: opts.seenAt?.(item.from) ?? null,
    ts: item.ts,
    lastSeen: peer?.lastSeen,
    now,
  });
}

/** Order Inbox items using the shared attention order (`needs-you` > `done` > `working` > `idle`), most recent first inside a rank. */
export function rankInboxItems<T extends InboxItem>(
  items: readonly T[],
  sort: InboxSort = "ranked",
  peers: readonly Peer[] = [],
  cards: readonly Card[] = [],
  opts: InboxRankOptions = {},
): T[] {
  if (sort === "newest") return [...items].sort((a, b) => b.ts - a.ts);
  if (sort === "project") return [...items].sort((a, b) => a.project.localeCompare(b.project) || b.ts - a.ts);
  return sortByAttention(items, item => inboxItemAttention(item, peers, cards, opts));
}

export function itemMatches(item: InboxItem, filter: InboxFilter, settled: ReadonlySet<string>): boolean {
  const done = settled.has(item.key) || (!item.authoritative && isAnswered(item));
  if (filter === "answered") return done;
  if (done) return false;
  if (filter === "tickets") return item.kind === "capture" && item.pending.length > 0;
  if (filter === "stale") return isStale(item);
  if (filter === "try") return false;
  if (filter === "questions" && item.kind === "chat") return true;
  if (!waitsOnYou(item, settled)) return false;
  if (filter === "needs") return true;
  return item.kind === filter.slice(0, -1);
}

export function searchInboxItems(items: InboxItem[], query: string, project: string): InboxItem[] {
  const needle = query.trim().toLowerCase();
  return items.filter(item => {
    if (project && item.project !== project) return false;
    if (!needle) return true;
    const refs = item.kind === "question" ? (item.message.refs ?? []).map(id => `#${id}`).join(" ") : "";
    return `${item.title} ${item.from} ${item.project} ${refs}`.toLowerCase().includes(needle);
  });
}
