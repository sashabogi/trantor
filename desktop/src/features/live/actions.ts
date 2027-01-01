import { invoke } from "@tauri-apps/api/core";
import { makeChip } from "../chat/attachments";
import { LiveFiles } from "./files";
import { posterOf, type LiveEntry, type LiveItem } from "./model";
import type { LiveApi } from "./api";
import type { DraftNote } from "./answer";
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
  const text = `About ${item.title}${entry ? `, ${entry.title}` : ""}: `;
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

/** Draws a note's pin (and arrow) on a copy of the picture, as it is sent beside the words. */
async function annotatedPicture(api: LiveApi, item: LiveItem, entry: LiveEntry, notes: DraftNote[]): Promise<string> {
  const files = new LiveFiles(api.file);
  try {
    const blob = await files.getBlob(item.project, item.id, entry);
    const url = URL.createObjectURL(blob);
    try {
      const image = await new Promise<HTMLImageElement>((resolve, reject) => {
        const held = new Image();
        held.onload = () => resolve(held);
        held.onerror = () => reject(new Error("The picture could not open."));
        held.src = url;
      });
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext("2d")!;
      ctx.drawImage(image, 0, 0);
      const side = Math.max(18, Math.round(Math.min(canvas.width, canvas.height) * 0.045));
      ctx.font = `600 ${Math.round(side * 0.62)}px Inter, system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      notes.forEach((note, index) => {
        const at = (share: number, size: number) => share * size;
        if (note.toX !== undefined && note.toY !== undefined) {
          ctx.strokeStyle = "#ffffff";
          ctx.lineWidth = Math.max(3, side * 0.16);
          ctx.lineCap = "round";
          ctx.beginPath();
          ctx.moveTo(at(note.x, canvas.width), at(note.y, canvas.height));
          ctx.lineTo(at(note.toX, canvas.width), at(note.toY, canvas.height));
          ctx.stroke();
          const angle = Math.atan2(at(note.toY, canvas.height) - at(note.y, canvas.height), at(note.toX, canvas.width) - at(note.x, canvas.width));
          ctx.fillStyle = "#ffffff";
          for (const turn of [-2.6, 2.6]) {
            ctx.beginPath();
            ctx.moveTo(at(note.toX, canvas.width), at(note.toY, canvas.height));
            ctx.lineTo(at(note.toX, canvas.width) + Math.cos(angle + turn) * side, at(note.toY, canvas.height) + Math.sin(angle + turn) * side);
            ctx.stroke();
          }
        }
        ctx.beginPath();
        ctx.arc(at(note.x, canvas.width), at(note.y, canvas.height), side / 2, 0, Math.PI * 2);
        ctx.fillStyle = "#5c58e8";
        ctx.fill();
        ctx.strokeStyle = "#ffffff";
        ctx.lineWidth = Math.max(2, side * 0.1);
        ctx.stroke();
        ctx.fillStyle = "#ffffff";
        ctx.fillText(String(index + 1), at(note.x, canvas.width), at(note.y, canvas.height));
      });
      const drawn = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
      if (!drawn) throw new Error("The annotated picture could not be drawn.");
      const bytes = new Uint8Array(await drawn.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
      return invoke<string>("save_pasted_image", { dataBase64: btoa(binary), kind: "image/png" });
    } finally { URL.revokeObjectURL(url); }
  } finally { files.dispose(); }
}

/**
 * Sends the composed answer: one message to the project chat, with each noted picture, pins and
 * arrows drawn in, named ahead of the words so the maker receives the files with the message.
 */
export async function sendLiveAnswer(api: LiveApi, item: LiveItem, targets: { entry: LiveEntry; notes: DraftNote[] }[], text: string): Promise<void> {
  const paths: string[] = [];
  for (const target of targets) {
    if (target.entry.type !== "image" || !target.notes.length) continue;
    try { paths.push(await annotatedPicture(api, item, target.entry, target.notes)); } catch { /* The words still name the spot. */ }
  }
  await sendLiveMessage(item.project, paths.length ? `${paths.join("\n")}\n${text}` : text);
}
