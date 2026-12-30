import type { Card, MachineHealthRow, Peer } from "../../shared/api/client";
import { ONLINE_MS } from "../../shared/presence";
import { hubActivity } from "../workspace/seatActivity";
import { chipFrom, epochMs, money, type BalanceRow } from "../fleet/balanceChips";
import { MACHINE_LOAD_WARN_PCT } from "../fleet/machineLoad";
import { metricsFor } from "../fleet/usageRoster";
import { PREVIEW_FILM } from "../live/LiveAsset";
import { displayEntries, dayTime, type LiveEntry, type LiveItem } from "../live/model";
import { projectColor, seatAgent, seatLabel } from "../../v2/ui/identity";

export type WorkingProject = {
  name: string; color: string;
  /** The card in work: what it says, and for how many minutes it is in work. Null while that is not known. */
  task: string | null; minutes: number | null; agents: string[];
};
export type RoomPlan = { key: string; label: string; used: number | null; value: string; reset: string };
export type RoomThing = { id: string; project: string; title: string; about: string; waits: boolean; making: boolean; progress: number | null; step: string; pictured: boolean; item: LiveItem; entry: LiveEntry | null; poster: LiveEntry | null };
export type RoomMachine = { name: string; busy: boolean };

const MINUTE = 60_000;
const AGENT_NAMES = { claude: "Claude", codex: "Codex", glm: "GLM", kimi: "Kimi", deepseek: "DeepSeek", gemini: "Gemini", agy: "Gemini", qwen: "Qwen", openrouter: "OpenRouter" } as const;
const isAgent = (name: string): name is keyof typeof AGENT_NAMES => name in AGENT_NAMES;
const nameOf = (session: string) => { const agent = seatAgent(session).toLowerCase(); return isAgent(agent) ? AGENT_NAMES[agent] : seatLabel(session) === "orchestrator" ? "Orchestrator" : seatLabel(session); };

/** When the card went into work the last time, from its own history. */
export function startOf(card: Card): number | null {
  const starts = (card.history ?? []).filter(step => step.to === "doing").map(step => step.ts);
  return starts.length ? Math.max(...starts) : null;
}
const working = (peer: Peer, now: number) => peer.project && peer.kind !== "tool" && peer.online !== false && now - (peer.lastSeen ?? 0) <= ONLINE_MS && hubActivity(peer.status) === "working";

/** The cards whose history is worth reading: in work, in a project where somebody works now. */
export function cardsInWork(peers: Peer[], states: Record<string, string>, cards: Card[], now: number): Map<string, Card | null> {
  const names = new Set(Object.keys(states).filter(name => states[name] === "working"));
  for (const peer of peers) if (peer.project && working(peer, now)) names.add(peer.project);
  return new Map([...names].sort().map(name => {
    const own = cards.filter(card => card.project === name && card.status === "doing" && card.source !== "session").sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
    const seats = new Set(peers.filter(peer => peer.project === name && working(peer, now)).map(peer => peer.session));
    return [name, own.find(card => seats.has(card.workedBy ?? card.assignee ?? "")) ?? own[0] ?? null] as const;
  }));
}
export function workingProjects(inWork: Map<string, Card | null>, starts: ReadonlyMap<number, number | null>, peers: Peer[], now: number, cardsKnown = true): WorkingProject[] {
  return [...inWork].map(([name, card]) => {
    const start = card ? starts.get(card.id) ?? null : null;
    const agents = [...new Set(peers.filter(peer => peer.project === name && working(peer, now)).map(peer => nameOf(peer.session)))].slice(0, 2);
    return { name, color: projectColor(name), task: card?.title ?? (cardsKnown ? "" : null), minutes: start === null ? null : Math.max(0, Math.floor((now - start) / MINUTE)), agents };
  });
}
/** "new at 6:10 PM" today, "new on Monday" within a week, else the date. */
export function newAt(reset: number | string | null, now: number): string {
  const at = epochMs(reset);
  if (at === null || at <= now) return "";
  const day = new Date(at);
  if (day.toDateString() === new Date(now).toDateString()) return `new at ${day.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`;
  return at - now < 6 * 24 * 60 * MINUTE ? `new on ${day.toLocaleDateString("en-US", { weekday: "long" })}` : `new on ${day.toLocaleDateString("en-US", { month: "short", day: "numeric" })}`;
}
/** Each plan by the window that is fullest. A plan that says nothing is left out. */
export function roomPlans(rows: BalanceRow[], now: number): RoomPlan[] {
  return rows.flatMap((row): RoomPlan[] => {
    const label = chipFrom(row, { now })?.label ?? row.provider;
    if (!row.ok) return [];
    if (row.kind === "prepaid" && row.remaining != null) return [{ key: row.provider, label, used: null, value: `${money(row.remaining, row.currency)} left`, reset: "" }];
    const known = metricsFor(row).filter(metric => metric.pct !== null && (epochMs(metric.resetAt) ?? Infinity) > now).sort((a, b) => (b.pct ?? 0) - (a.pct ?? 0))[0];
    return known?.pct == null ? [] : [{ key: row.provider, label, used: known.pct, value: `${Math.round(known.pct)}%`, reset: newAt(known.resetAt, now) }];
  });
}

const KIND = { image: "Picture", film: "Film", sound: "Sound", model: "Model" } as const;
/** The newest things in Live. A time the hub did not say is left out. */
export function roomThings(items: LiveItem[], now: number): RoomThing[] {
  return [...items].sort((a, b) => b.updatedAt - a.updatedAt).map(item => {
    const entry = displayEntries(item).slice(-1)[0] ?? null, poster = item.entries.find(one => one.id === entry?.poster) ?? null, making = item.state === "running";
    const what = entry ? KIND[entry.type] : making ? "Being made" : item.state === "stopped" ? "Stopped" : "Finished";
    const when = item.updatedAt > 0 ? dayTime(item.updatedAt, now).replace(/^today /, "").replace(/ (?=[AP]M$)/, "\u00a0") : "";
    const step = item.stepTotal > 0 ? `Step ${item.stepNumber} of ${item.stepTotal}` : "";
    return { id: item.id, project: item.project, title: item.title, waits: item.mark === "waits", making, progress: making ? item.progress : null, step: making ? [step, item.step].filter(Boolean).join(", ") : "",
      item, entry, poster, pictured: entry?.type === "image" || poster !== null || entry?.type === "film" && entry.size <= PREVIEW_FILM, about: [what, item.project, when].filter(Boolean).join(", ") };
  });
}
export type PlacedThings = { large: RoomThing | null; list: RoomThing[] };
/** The large place takes the newest thing with a picture. Without any it takes the newest that is being made, and else stays empty. */
export function placeThings(things: RoomThing[], rows: number): PlacedThings {
  const large = things.find(thing => thing.pictured) ?? things.find(thing => thing.making) ?? null;
  return { large, list: things.filter(thing => thing !== large).slice(0, rows) };
}
/** A small window has room for fewer plans: the fullest ones, in their usual order. */
export function fullestPlans(plans: RoomPlan[], most: number): RoomPlan[] {
  const kept = new Set([...plans].sort((a, b) => (b.used ?? 0) - (a.used ?? 0)).slice(0, most));
  return plans.filter(plan => kept.has(plan));
}
export const roomMachines = (rows: MachineHealthRow[], staleAfter: number, now: number, most = 3): RoomMachine[] =>
  rows.filter(row => now - row.ts <= staleAfter).slice(0, most).map(row => ({ name: row.machine, busy: row.cpuPct > MACHINE_LOAD_WARN_PCT }));
