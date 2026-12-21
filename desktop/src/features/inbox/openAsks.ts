// #17577: the operator's OPEN asks per project, shared between the Chat card that answers them and
// the chat links that must open one. Chat's OperatorAsk publishes what it reads off the bus through
// the Inbox's own needs-you rule; nothing here decides what is open, it only remembers.
import { useSyncExternalStore } from "react";
import type { Message } from "../../shared/api/client";

const NONE: readonly Message[] = [];
const open = new Map<string, readonly Message[]>();
const listeners = new Set<() => void>();

const sameAsks = (a: readonly Message[], b: readonly Message[]) => a.length === b.length && a.every((ask, i) => ask.id === b[i]?.id);

export function publishOpenAsks(project: string, asks: readonly Message[]): void {
  const known = open.get(project);
  // A re-read hands back fresh objects for the same asks; the set only changes when an ask does.
  if (known ? sameAsks(known, asks) : asks.length === 0) return;
  if (asks.length) open.set(project, asks); else open.delete(project);
  for (const wake of listeners) wake();
}

export function openAsksFor(project: string): readonly Message[] {
  return open.get(project) ?? NONE;
}

/** The open ask a chat `#id` names, when it is one. */
export function openAskFor(project: string, id: number): Message | undefined {
  return openAsksFor(project).find(ask => ask.id === id);
}

export function watchOpenAsks(wake: () => void): () => void {
  listeners.add(wake);
  return () => { listeners.delete(wake); };
}

export function useOpenAsks(project: string): readonly Message[] {
  return useSyncExternalStore(watchOpenAsks, () => openAsksFor(project), () => openAsksFor(project));
}
