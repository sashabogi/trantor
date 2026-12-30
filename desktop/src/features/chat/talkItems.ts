// #18959: the messages between this chat's agent and the others, from the hub, beside the transcript by time.
// Pure rules only: which messages a person reads, which are one card, and where in the turns they stand.
import type { HubEvent } from "../../shared/api/client";
import { isBusNudge, parseAgentEnvelopes } from "./agentEnvelopes";
import { isGeneratedHookFeedback, isGeneratedStartup } from "./startupMessages";
import type { Turn } from "./streaming";

export type TalkMessage = {
  id: number; ts: number; from: string; to: string; project: string; text: string;
  kind?: string; re?: number;
  /** The sender said it needs no answer. */
  quiet?: boolean;
  /** Only the start of the words is here yet. */
  cut?: boolean;
};

/** One message as this chat sees it: the other side, and whether it went out from here. */
export type Said = TalkMessage & { partner: string; out: boolean; helper: boolean; status: boolean };
export type TalkCard = { kind: "card"; key: string; partner: string; project: string; messages: Said[]; waiting: Said | null };
export type TalkLine = { kind: "helper"; key: string; partner: string; message: Said };
export type TalkItem = TalkCard | TalkLine;
/** What stands after a turn, by the turn's index in the transcript. */
export type TalkLayout = { after: Map<number, TalkItem[]>; count: number; newest: string | null; people: { partner: string; helper: boolean; count: number }[] };
export const NO_TALK: TalkLayout = { after: new Map(), count: 0, newest: null, people: [] };

export const projectOf = (session: string): string => session.slice(session.indexOf(":") + 1);

/** A stream frame or a row of /events. The hub also pushes bare messages, which carry `from` and `to`. */
export function talkMessage(event: HubEvent, me: string): TalkMessage | null {
  if (event.type !== "message") return null;
  const id = Number(event.msgId), from = event.by ?? "", to = event.toSession ?? "", text = event.text ?? "";
  if (!Number.isSafeInteger(id) || id <= 0 || !text.trim() || (from !== me && to !== me)) return null;
  const message: TalkMessage = { id, ts: event.ts, from, to, project: event.project ?? "", text };
  // An older hub names no kind, but only a receipt says what it covers.
  const kind = event.kind || (event.covers ? "receipt" : "");
  if (kind) message.kind = kind;
  if (event.re) message.re = event.re;
  if (event.wake === false) message.quiet = true;
  if (event.cut) message.cut = true;
  return message;
}

/** By id, oldest first. Whole words never give way to a cut copy; the same rows keep the same list. */
export function mergeTalk(known: readonly TalkMessage[], more: readonly TalkMessage[], keep: number): readonly TalkMessage[] {
  const byId = new Map(known.map(message => [message.id, message]));
  let changed = false;
  for (const message of more) {
    const had = byId.get(message.id);
    if (had && (message.cut || !had.cut)) continue;
    byId.set(message.id, message);
    changed = true;
  }
  return changed ? [...byId.values()].sort((a, b) => a.id - b.id).slice(-keep) : known;
}

const DUTY = /^(?:hub:.*|.*:(?:trantor-duty|fleet))$/;
const EXTENSION = /^⏳\s*\S+ turn extended\b/;
/** A receipt that says something went wrong is news; "done" is not. */
const TROUBLE = /^(?:⛔|⚠|🫥|❓|❌|🛑)/u;

/** The message as a person should see it, or null for what they never need: the machinery's own lines. */
export function said(message: TalkMessage, me: string): Said | null {
  const out = message.from === me, partner = out ? message.to : message.from;
  // People, the owner's mailbox and "all" are no agent on the other side.
  if ((!out && message.to !== me) || partner === me || !/^[^:\s]+:[^:\s]+$/.test(partner) || partner.startsWith("person:") || DUTY.test(partner)) return null;
  if (EXTENSION.test(message.text.trimStart())) return null;
  const receipt = message.kind === "receipt";
  if (receipt && !TROUBLE.test(message.text.trimStart())) return null;
  return { ...message, partner, out, helper: projectOf(partner) === projectOf(me), status: receipt || message.kind === "status" };
}

const asksBack = (m: Said) => !m.quiet && !m.status && m.kind !== "delivery" && m.kind !== "alert"
  && (m.kind === "ask" || /[?？](?=["'”’)\]]*(?:\s|$))/.test(m.text.replace(/https?:\/\/\S+/g, "")));

/** Per other side, the first question the opposite side has not written back to yet. */
function openQuestions(messages: readonly Said[]): Map<string, Said> {
  const open = new Map<string, Said>();
  for (const message of messages) {
    const asked = open.get(message.partner);
    if (asked && asked.out !== message.out && !message.status) open.delete(message.partner);
    if (!open.has(message.partner) && asksBack(message)) open.set(message.partner, message);
  }
  return open;
}

const speaks = new WeakMap<Turn, boolean>();
/** Words a person reads between two messages: theirs, or the agent's. Tools, nudges and envelopes are none. */
function isSpeech(turn: Turn): boolean {
  let known = speaks.get(turn);
  if (known === undefined) {
    known = turn.blocks.some(block => block.kind === "divider" || block.kind === "image" || (block.kind === "text" && !!block.text.trim() && (turn.role !== "user" || !!turn.user_authored ||
      !(isBusNudge(block.text) || parseAgentEnvelopes(block.text) || isGeneratedStartup(block.text) || isGeneratedHookFeedback(block.text)))));
    speaks.set(turn, known);
  }
  return known;
}

/** Every message at its place in the turns. Messages older than the transcript belong to an earlier one. */
export function layoutTalk(turns: readonly Turn[], messages: readonly Said[], helpers: boolean): TalkLayout {
  const start = turns.find(turn => turn.ts !== undefined)?.ts;
  if (start === undefined || !messages.length) return NO_TALK;
  const open = openQuestions(messages);
  const shown = messages.filter(m => m.ts >= start && (helpers || !m.helper));
  if (!shown.length) return NO_TALK;
  const after = new Map<number, TalkItem[]>();
  const placed: { at: number; item: TalkItem }[] = [];
  let card: { at: number; item: TalkCard } | null = null;
  let next = 0, clock = start;
  const place = (at: number, before: number) => {
    for (; next < shown.length && shown[next].ts < before; next++) {
      const message = shown[next];
      if (message.helper) {
        card = null;
        placed.push({ at, item: { kind: "helper", key: `m${message.id}`, partner: message.partner, message } });
        continue;
      }
      if (card?.item.partner !== message.partner) {
        card = { at, item: { kind: "card", key: `m${message.id}`, partner: message.partner, project: projectOf(message.partner), messages: [], waiting: null } };
        placed.push(card);
      }
      // A card stands where its last message came.
      card.at = at;
      card.item.messages.push(message);
      if (open.get(message.partner)?.id === message.id) card.item.waiting = message;
    }
  };
  turns.forEach((turn, i) => {
    // The clock of a transcript only goes forward; a row without a time stands with the one before.
    if (turn.ts !== undefined && turn.ts > clock) { clock = turn.ts; place(i - 1, clock); }
    if (isSpeech(turn)) card = null;
  });
  place(turns.length - 1, Infinity);
  const people = new Map<string, { partner: string; helper: boolean; count: number }>();
  for (const { partner, helper } of shown) {
    const who = people.get(partner) ?? { partner, helper, count: 0 };
    who.count++; people.set(partner, who);
  }
  let newest: string | null = null;
  for (const { at, item } of placed) {
    const row = after.get(at);
    if (row) row.push(item); else after.set(at, [item]);
    if (item.kind === "card") newest = item.key;
  }
  return { after, count: shown.length, newest, people: [...people.values()].sort((a, b) => Number(a.helper) - Number(b.helper) || b.count - a.count) };
}

const sameList = <T,>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((one, i) => one === b[i]);
const sameItem = (a: TalkItem, b: TalkItem) => a.kind === "card"
  ? b.kind === "card" && a.waiting === b.waiting && sameList(a.messages, b.messages)
  : b.kind === "helper" && a.message === b.message;

/** The new layout with every card and place that did not change taken from the old one, so only a changed card is drawn again. */
export function keepLayout(old: TalkLayout, next: TalkLayout): TalkLayout {
  const items = new Map([...old.after.values()].flat().map(item => [item.key, item]));
  // A place can move by a turn while its cards stay the same, so a list is found by its first card.
  const lists = new Map([...old.after.values()].map(list => [list[0].key, list]));
  const after = new Map([...next.after].map(([at, list]) => {
    const kept = list.map(item => { const had = items.get(item.key); return had && sameItem(had, item) ? had : item; });
    const had = lists.get(kept[0].key);
    return [at, had && sameList(had, kept) ? had : kept] as const;
  }));
  return { ...next, after };
}
