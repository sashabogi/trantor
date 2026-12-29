import { invoke } from "@tauri-apps/api/core";
import { makeChip } from "../chat/attachments";
import { LiveFiles } from "./files";
import { posterOf, type LiveEntry, type LiveItem } from "./model";
import type { LiveApi } from "./api";
const senders = new Map<string, (text: string) => Promise<void>>();
export function registerLiveSender(project: string, send: (text: string) => Promise<void>) {
  senders.set(project, send);
  return () => { if (senders.get(project) === send) senders.delete(project); };
}
export async function sendLiveMessage(project: string, text: string) {
  const send = senders.get(project);
  if (!send) throw new Error("Open the project's chat to send this message.");
  await send(text);
}
export async function liveDraft(api: LiveApi, item: LiveItem, entry?: LiveEntry) {
  const picture = posterOf(item, entry);
  const text = `About ${item.title}${entry ? ` — ${entry.title}` : ""}: `;
  if (!picture) return { project: item.project, text };
  const files = new LiveFiles(api.file);
  try {
    const blob = await files.getBlob(item.project, item.id, picture);
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    const path = await invoke<string>("save_pasted_image", { dataBase64: btoa(binary), kind: picture.mime });
    return { project: item.project, text, chips: [makeChip(`live-${item.id}-${picture.id}`, path, picture.size)] };
  } finally { files.dispose(); }
}
