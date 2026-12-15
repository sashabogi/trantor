import type { SavedPrompt } from "../../features/chat/savedPrompts";

let pending: { project: string; prompt: SavedPrompt } | null = null;
const watchers = new Set<() => void>();

export function runSavedPrompt(project: string, prompt: SavedPrompt): void {
  pending = { project, prompt };
  watchers.forEach(wake => wake());
}

export function takeSavedPrompt(project: string): SavedPrompt | null {
  if (pending?.project !== project) return null;
  const prompt = pending.prompt;
  pending = null;
  return prompt;
}

export function watchSavedPrompt(wake: () => void): () => void {
  watchers.add(wake);
  return () => { watchers.delete(wake); };
}
