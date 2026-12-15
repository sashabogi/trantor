import { useSyncExternalStore } from "react";

export type SavedPrompt = { id: string; name: string; text: string };

export const SAVED_PROMPTS_STORAGE_KEY = "trantor.savedPrompts";
const EMPTY: readonly SavedPrompt[] = [];
const listeners = new Set<() => void>();
let snapshot: readonly SavedPrompt[] = EMPTY;
let loaded = false;

function text(value: string | undefined): string {
  return value && String(value) === value ? value.trim() : "";
}

function readSavedPrompts(): readonly SavedPrompt[] {
  try {
    // SAFETY: storage is an external boundary; Array.isArray and text() validate every field below.
    const parsed = JSON.parse(localStorage.getItem(SAVED_PROMPTS_STORAGE_KEY) ?? "[]") as Array<Partial<SavedPrompt> | null> | null;
    if (!Array.isArray(parsed)) return EMPTY;
    const seen = new Set<string>();
    return parsed.flatMap(row => {
      if (!row || Array.isArray(row)) return [];
      const prompt = { id: text(row.id), name: text(row.name), text: text(row.text) };
      if (!prompt.id || !prompt.name || !prompt.text || seen.has(prompt.id)) return [];
      seen.add(prompt.id);
      return [prompt];
    });
  } catch {
    return EMPTY;
  }
}

function load(): void {
  if (loaded) return;
  snapshot = readSavedPrompts();
  loaded = true;
}

export function getSavedPrompts(): readonly SavedPrompt[] {
  load();
  return snapshot;
}

export function writeSavedPrompts(prompts: readonly SavedPrompt[]): boolean {
  snapshot = [...prompts];
  loaded = true;
  let persisted = false;
  try {
    localStorage.setItem(SAVED_PROMPTS_STORAGE_KEY, JSON.stringify(snapshot));
    persisted = localStorage.getItem(SAVED_PROMPTS_STORAGE_KEY) === JSON.stringify(snapshot);
  } catch {}
  listeners.forEach(listener => listener());
  return persisted;
}

export function subscribeSavedPrompts(listener: () => void): () => void {
  load();
  const storage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== SAVED_PROMPTS_STORAGE_KEY) return;
    snapshot = readSavedPrompts();
    listener();
  };
  window.addEventListener("storage", storage);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", storage);
  };
}

export function useSavedPrompts(): readonly SavedPrompt[] {
  return useSyncExternalStore(subscribeSavedPrompts, getSavedPrompts, () => EMPTY);
}

export function filterSavedPrompts(prompts: readonly SavedPrompt[], query: string): SavedPrompt[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return prompts.filter(prompt => words.every(word => `${prompt.name} ${prompt.text}`.toLowerCase().includes(word)));
}
