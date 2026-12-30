// #18959: how the messages between agents start in a chat, and what one chat was told instead.
import { useSyncExternalStore } from "react";
import { domStore } from "./prefs";

export type TalkStart = "folded" | "open" | "hidden";
const START = "trantor.chat.agentMessages", HELPERS = "trantor.chat.helperWords";
const chatKey = (project: string) => `${START}.${project}`;
const listeners = new Set<() => void>();
/** Holds a choice for this run when the store refuses it. */
const unsaved = new Map<string, string>();

function read(key: string): string | null {
  const kept = unsaved.get(key);
  if (kept !== undefined) return kept;
  try { return domStore()?.getItem(key) ?? null; } catch { return null; }
}
function write(key: string, value: string) {
  try {
    const store = domStore();
    if (store) { store.setItem(key, value); unsaved.delete(key); } else unsaved.set(key, value);
  } catch { unsaved.set(key, value); }
  for (const listener of listeners) listener();
}

export function talkStart(): TalkStart {
  const saved = read(START);
  return saved === "open" || saved === "hidden" ? saved : "folded";
}
export const saveTalkStart = (start: TalkStart) => write(START, start);
export const helperWords = (): boolean => read(HELPERS) !== "off";
export const saveHelperWords = (on: boolean) => write(HELPERS, on ? "on" : "off");

/** The chat's own switch wins over the start in Settings. Shown again, a chat that starts hidden is folded. */
export function chatTalk(project: string): TalkStart {
  const own = read(chatKey(project)), start = talkStart();
  if (own === "hidden") return "hidden";
  return own === "shown" && start === "hidden" ? "folded" : start;
}
export const saveChatTalk = (project: string, shown: boolean) => write(chatKey(project), shown ? "shown" : "hidden");

function watch(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => { listeners.delete(listener); window.removeEventListener("storage", listener); };
}
export const useTalkStart = () => useSyncExternalStore(watch, talkStart);
export const useHelperWords = () => useSyncExternalStore(watch, helperWords);
export const useChatTalk = (project: string) => useSyncExternalStore(watch, () => chatTalk(project));
