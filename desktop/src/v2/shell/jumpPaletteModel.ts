import type { Card, FileHold, Message, Proposal } from "../../shared/api/client";
import { rankFleetSeats, type Attention, type FleetAttentionInput, type RankedSeat } from "../../shared/attention";
import { cachedPr } from "../screens/Code/prApi";

export type JumpModelInput = FleetAttentionInput & {
  machineName?: (label: string) => string;
  prNumbers?: Readonly<Record<string, number>>;
};

export type JumpSeatRow = {
  key: string;
  session: string;
  seatKey: string;
  label: string;
  project: string;
  machine?: string;
  machineRaw?: string;
  attention: Attention;
  online: boolean;
  isOrchestrator: boolean;
  cardNumber?: number;
  cardTitle?: string;
  status?: string;
  doing: string;
  prNumbers: number[];
  ts: number;
};

export function formatJumpAge(ts: number, now: number = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const sec = Math.max(0, Math.floor((now - ts) / 1000));
  if (sec < 5) return "just now";
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

export function extractPrNumbersFromText(text: string | undefined): number[] {
  if (!text) return [];
  const found = new Set<number>();
  for (const re of [/\bpr\s*#?(\d+)\b/gi, /\/pull\/(\d+)\b/gi]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n > 0) found.add(n);
    }
  }
  return [...found];
}

function extractCardNumberFromStatus(status: string | undefined): number | undefined {
  if (!status) return undefined;
  const withoutPr = status.replace(/\bpr\s*#?\d+\b/gi, "").replace(/\/pull\/\d+\b/gi, "");
  const cardMatch = /\bcard\s*#?(\d+)\b/i.exec(withoutPr) ?? /(?:^|[\s·(])#(\d+)\b/.exec(withoutPr);
  if (!cardMatch) return undefined;
  const n = Number(cardMatch[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : undefined;
}

type ResolvedCard = { card?: Card; cardNumber?: number };
function resolveCard(seat: RankedSeat, cards: readonly Card[]): ResolvedCard {
  if (seat.card) return { card: seat.card, cardNumber: seat.card.id };
  const mentioned = extractCardNumberFromStatus(seat.status);
  if (mentioned == null) return {};
  const found = cards.find(c => c.id === mentioned && (!seat.project || !c.project || c.project === seat.project));
  return { card: found, cardNumber: mentioned };
}

function resolvePrNumbers(
  seat: RankedSeat,
  card: Card | undefined,
  messages: readonly Message[],
  explicit?: Readonly<Record<string, number>>,
): number[] {
  const found = new Set<number>();
  const agent = seat.isOrchestrator ? null : seat.session.split(":")[0];
  const add = (n: number | undefined | null) => {
    if (n != null && Number.isSafeInteger(n) && n > 0) found.add(n);
  };
  if (explicit) {
    add(explicit[seat.session]);
    if (seat.project && agent) add(explicit[`${seat.project}:${agent}`]);
    if (seat.project) add(explicit[`${seat.project}:${seat.seatKey}`]);
    add(explicit[seat.seatKey]);
  }
  if (seat.project) {
    add(cachedPr(seat.project, agent)?.number);
  }
  for (const n of extractPrNumbersFromText(card?.title)) add(n);
  for (const n of extractPrNumbersFromText(card?.summary)) add(n);
  for (const n of extractPrNumbersFromText(seat.status)) add(n);
  for (const m of messages) {
    if (m.from !== seat.session) continue;
    for (const n of extractPrNumbersFromText(m.text)) add(n);
  }
  return [...found];
}

function buildDoingText(
  seat: RankedSeat,
  card: Card | undefined,
  cardNumber: number | undefined,
  holds: readonly FileHold[],
  proposals: readonly Proposal[],
  messages: readonly Message[],
): string {
  if (card) return `#${card.id} ${card.title}`;
  if (seat.attention.reason === "pending-hold") {
    const hold = holds.find(h => h.status === "pending" && h.session === seat.session);
    if (hold) {
      const file = hold.file.split("/").pop() || hold.file;
      return `needs you: approve edit ${file}`;
    }
  }
  if (seat.attention.reason === "pending-proposal") {
    const proposal = proposals.find(p => p.status === "pending" && p.session === seat.session);
    if (proposal) return `needs you: approve ${proposal.scope}`;
  }
  if (seat.attention.reason === "pending-ask") {
    let newest: Message | undefined;
    for (const m of messages) {
      if (m.from === seat.session && m.text.trim() && (!newest || m.ts >= newest.ts)) newest = m;
    }
    if (newest) {
      const firstLine = newest.text.trim().split("\n")[0]?.trim();
      if (firstLine) return firstLine;
    }
  }
  if (seat.status) return seat.status;
  if (cardNumber != null) return `#${cardNumber}`;
  return seat.online ? "idle" : "offline";
}

export function buildJumpRows(input: JumpModelInput): JumpSeatRow[] {
  const ranked = rankFleetSeats(input);
  const cards = input.cards ?? [];
  const holds = input.holds ?? [];
  const proposals = input.proposals ?? [];
  const messages = input.messages ?? [];
  return ranked.map(seat => {
    const { card, cardNumber } = resolveCard(seat, cards);
    const prNumbers = resolvePrNumbers(seat, card, messages, input.prNumbers);
    const machineRaw = seat.machine;
    const machine = machineRaw ? (input.machineName ? input.machineName(machineRaw) : machineRaw) : undefined;
    const doing = buildDoingText(seat, card, cardNumber, holds, proposals, messages);
    return {
      key: `${seat.project}\u0000${seat.seatKey}`,
      session: seat.session,
      seatKey: seat.seatKey,
      label: seat.label,
      project: seat.project,
      machine,
      machineRaw,
      attention: seat.attention,
      online: seat.online,
      isOrchestrator: seat.isOrchestrator,
      cardNumber,
      cardTitle: card?.title,
      status: seat.status,
      doing,
      prNumbers,
      ts: seat.attention.ts || seat.lastSeen || 0,
    };
  });
}

function matchesNumber(num: number, digits: string): boolean {
  const s = String(num);
  return s === digits || s.startsWith(digits);
}

function matchesToken(row: JumpSeatRow, token: string): boolean {
  if (token.startsWith("pr:")) {
    const digits = token.slice(3);
    return row.prNumbers.some(n => matchesNumber(n, digits));
  }
  if (token.startsWith("card:")) {
    const digits = token.slice(5);
    return row.cardNumber != null && matchesNumber(row.cardNumber, digits);
  }
  if (token.startsWith("#")) {
    const rest = token.slice(1);
    if (!rest) return row.cardNumber != null || row.prNumbers.length > 0;
    if (/^\d+$/.test(rest)) {
      return (row.cardNumber != null && matchesNumber(row.cardNumber, rest))
        || row.prNumbers.some(n => matchesNumber(n, rest));
    }
    return row.label.toLowerCase().includes(rest)
      || row.project.toLowerCase().includes(rest)
      || (row.machine ?? "").toLowerCase().includes(rest)
      || (row.machineRaw ?? "").toLowerCase().includes(rest);
  }
  if (/^\d+$/.test(token)) {
    return (row.cardNumber != null && String(row.cardNumber).includes(token))
      || row.prNumbers.some(n => String(n).includes(token))
      || row.label.toLowerCase().includes(token)
      || row.project.toLowerCase().includes(token)
      || (row.machine ?? "").toLowerCase().includes(token)
      || (row.machineRaw ?? "").toLowerCase().includes(token);
  }
  if (token === "pr" && row.prNumbers.length > 0) return true;
  return row.label.toLowerCase().includes(token)
    || row.session.toLowerCase().includes(token)
    || row.project.toLowerCase().includes(token)
    || (row.machine ?? "").toLowerCase().includes(token)
    || (row.machineRaw ?? "").toLowerCase().includes(token);
}

export function filterJumpRows(rows: readonly JumpSeatRow[], query: string): JumpSeatRow[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return [...rows];
  const normalized = trimmed
    .replace(/\bpr\s*#?\s*(\d+)\b/g, "pr:$1")
    .replace(/\bcard\s*#?\s*(\d+)\b/g, "card:$1");
  const tokens = normalized.split(/\s+/).filter(Boolean);
  return rows.filter(row => tokens.every(token => matchesToken(row, token)));
}
