import { useSyncExternalStore } from "react";

export type ChatContextSetting = "selection" | "pins";
const key = (setting: ChatContextSetting) => `trantor.chat-context.${setting}`;
const listeners = new Set<() => void>();
export function chatContextEnabled(setting: ChatContextSetting): boolean {
  return localStorage.getItem(key(setting)) !== "off";
}
export function setChatContextEnabled(setting: ChatContextSetting, enabled: boolean) {
  localStorage.setItem(key(setting), enabled ? "on" : "off");
  listeners.forEach(listener => listener());
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener("storage", listener);
  return () => { listeners.delete(listener); window.removeEventListener("storage", listener); };
}
export function useChatContextEnabled(setting: ChatContextSetting) {
  return useSyncExternalStore(subscribe, () => chatContextEnabled(setting));
}
