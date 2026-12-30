import { useSyncExternalStore } from "react";
import type { SavedPrompt } from "../../features/chat/savedPrompts";

// What was asked for a project's chat and not sent yet. It is kept on disk too: without an orchestrator it
// waits for one, and closing the app must not lose it (#19047).
const KEY = "trantor.waitingPrompts";
type Waiting = Record<string, SavedPrompt>;
/** Set while the disk refuses: what waits is then only in memory. */
let memory: Waiting | null = null;
const watchers = new Set<() => void>();

function read(): Waiting {
  if (memory) return memory;
  try {
    const kept = localStorage.getItem(KEY);
    // SAFETY: only this file writes the record, always as prompts by project.
    return kept === null ? {} : JSON.parse(kept) as Waiting;
  } catch { return {}; }
}
function write(next: Waiting): void {
  memory = null;
  try { if (Object.keys(next).length) localStorage.setItem(KEY, JSON.stringify(next)); else localStorage.removeItem(KEY); } catch { memory = next; }
  watchers.forEach(wake => wake());
}

export function runSavedPrompt(project: string, prompt: SavedPrompt): void {
  const all = read(), before = all[project];
  // A second question on the map while the first still waits joins it instead of taking its place.
  write({ ...all, [project]: before?.id === "map-question" && prompt.id === before.id ? { ...prompt, text: `${before.text}\n\n${prompt.text}` } : prompt });
}

export function takeSavedPrompt(project: string): SavedPrompt | null {
  const { [project]: prompt, ...rest } = read();
  if (!prompt) return null;
  write(rest);
  return prompt;
}

export function watchSavedPrompt(wake: () => void): () => void {
  watchers.add(wake);
  return () => { watchers.delete(wake); };
}

/** The words that still wait for this project's chat. */
export const useWaitingPrompt = (project: string): string | null => useSyncExternalStore(watchSavedPrompt, () => read()[project]?.text ?? null);
