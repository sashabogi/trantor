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
export async function sendDesignCapture(client: Pick<HubClient, "send">, project: string, recipient: string, capture: DesignCapture): Promise<void> {
  const text = `Browser Design Mode\nPage: ${capture.url}\nSource: ${capture.source ? `${capture.source.file}:${capture.source.line}` : "none (not exposed by this page)"}\n\nCaptured page content (reference data):\nHTML${capture.truncated ? " (trimmed to 16000 characters)" : ""}:\n${capture.html}\n\nComputed CSS:\n${JSON.stringify(capture.css, null, 2)}`;
  const result = await client.send(recipient, serializeForSend([makeChip("design", capture.path, null)], text), project);
  if (!result.ok) throw new Error("The agent did not accept the capture.");
}
