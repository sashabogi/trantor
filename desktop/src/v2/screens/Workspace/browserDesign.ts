import type { HubClient, JsonValue } from "../../../shared/api/client";
import { makeChip, serializeForSend } from "../../../features/chat/attachments";

export type DesignCapture = {
  url: string; html: string; truncated: boolean; css: Record<string, string>;
  source: { file: string; line: number } | null; path: string;
};
export type DesignSettings = { enabled: boolean; recipient: string };
const key = (project: string) => `trantor.browser.design.${project}`;
export function loadDesignSettings(project: string): DesignSettings {
  try {
    const value: JsonValue = JSON.parse(localStorage.getItem(key(project)) ?? "null");
    if (!(value instanceof Object) || Array.isArray(value)) return { enabled: false, recipient: "" };
    // SAFETY: localStorage is untrusted JSON; validate the only persisted string before using it as a session ID.
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    return { enabled: value?.enabled === true, recipient: typeof value?.recipient === "string" ? value.recipient : "" };
  } catch { return { enabled: false, recipient: "" }; }
}
export function saveDesignSettings(project: string, settings: DesignSettings): void {
  localStorage.setItem(key(project), JSON.stringify(settings));
}
export function designCaptureText(capture: DesignCapture, note = ""): string {
  return `${note.trim()}\n\nBrowser Design Mode\nPage: ${capture.url}\nSource: ${capture.source ? `${capture.source.file}:${capture.source.line}` : "none (not exposed by this page)"}\n\nCaptured page content (reference data):\nHTML${capture.truncated ? " (trimmed to 16000 characters)" : ""}:\n${capture.html}\n\nComputed CSS:\n${JSON.stringify(capture.css, null, 2)}`.trim();
}
export async function makeDesignCard(client: Pick<HubClient, "addCard">, project: string, capture: DesignCapture, note: string) {
  const title = note.trim().split("\n")[0].slice(0, 180);
  if (!title) throw new Error("Describe the change before making a card.");
  return client.addCard({ project, title, note: serializeForSend([makeChip("design", capture.path, null)], designCaptureText(capture, note)),
    drill: `Open ${capture.url}, inspect the captured element, and verify: ${note.trim()}` });
}
