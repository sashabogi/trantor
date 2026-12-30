// Attachments for Composer2: one chip model for native and HTML5 drops, paste and the picker.
import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type RefObject } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { attachmentInfo } from "../../shared/api/client";
import { describeHit, dropPointToCss } from "../../shared/dropPoint";
import { createDragTrace } from "../../shared/dragTrace";
import { addChips, chipKind, makeChip, pastedImage, removeChip, serializeForSend, type AttachmentChip, type ImageAnnotation } from "../../features/chat/attachments";
import { nextChipId } from "../../features/chat/composerDraft";
import { composerTakesDrop } from "../../features/chat/Composer";

export type AttachmentsApi = {
  chips: AttachmentChip[];
  /** The composer locates its enclosing chat-column drop target through this ref. */
  rootRef: RefObject<HTMLDivElement | null>;
  dropActive: boolean;
  addPath: (path: string) => void;
  remove: (id: string) => void;
  replaceImage?: (id: string, path: string, annotation?: ImageAnnotation) => void;
  clear: () => void;
  /** Paperclip door: the picked image files become chips. */
  pick: (files: File[]) => void;
  /** Paste door: an image on the clipboard becomes a chip, text pastes untouched. */
  onPaste: (e: ClipboardEvent<HTMLTextAreaElement>) => void;
  /** #14488: adopt a saved draft's chips — the restore path from composer_draft_get. */
  restore: (chips: AttachmentChip[]) => void;
  /** The classic wire text: chips ahead of the words (serializeForSend). */
  serialize: (draft: string) => string;
  error: string | null;
};

const traceDrop = (line: string) => { void invoke("app_log", { line: `drop #11513 ${line}` }).catch(() => {}); };
const REFUSAL = "Only images can be attached";

function pathFromFileUrl(value: string): string | null {
  if (!value.startsWith("file:")) return value;
  try {
    const url = new URL(value);
    return url.protocol === "file:" ? decodeURIComponent(url.pathname) : null;
  } catch {
    return null;
  }
}

/** Writes a File's bytes to ~/.agent-bus/attachments via the classic save_pasted_image command (chunked base64). */
async function saveFile(file: File): Promise<string> {
  const u8 = new Uint8Array(await file.arrayBuffer());
  let bin = "";
  for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
  return invoke<string>("save_pasted_image", { dataBase64: btoa(bin), kind: file.type });
}

export function useAttachments(): AttachmentsApi {
  const [chips, setChips] = useState<AttachmentChip[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [dropActive, setDropActive] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const dropTarget = () => rootRef.current?.closest<HTMLElement>("[data-chat-drop-target]") ?? rootRef.current;

  const attach = useCallback((paths: string[], size: number | null) => {
    if (!paths.length) return;
    setChips(cs => addChips(cs, paths.map(p => makeChip(nextChipId(), p, size))));
    if (size !== null) return;
    for (const p of paths) {
      void attachmentInfo(p).then(info => {
        if (info) setChips(cs => cs.map(c => (c.path === p && c.size === null ? { ...c, size: info.bytes } : c)));
      });
    }
  }, []);

  const attachPaths = useCallback((paths: string[]) => {
    const images = paths.map(pathFromFileUrl).filter((path): path is string => !!path && chipKind(path) === "image");
    if (images.length !== paths.length) setError(REFUSAL);
    else setError(null);
    attach(images, null);
  }, [attach]);

  // A screenshot tool drops image data, not a file URL, so Tauri reports empty paths (#15038).
  const attachFromPasteboard = useCallback(async () => {
    let found: string[] = [];
    try { found = await invoke<string[]>("drag_pasteboard_images"); } catch { found = []; }
    traceDrop(`composer2 paths=0 pasteboard=${found.length}`);
    if (found.length) attachPaths(found);
    else setError(REFUSAL);
  }, [attachPaths]);

  const saveAll = useCallback((files: File[]) => {
    const images = files.filter(file => file.type.startsWith("image/") || chipKind(file.name) === "image");
    if (images.length !== files.length) setError(REFUSAL);
    else setError(null);
    for (const file of images) {
      saveFile(file).then(path => attach([path], file.size))
        .catch(err => setError(`attachment failed: ${err instanceof Error ? err.message : String(err)}`));
    }
  }, [attach]);

  // Tauri intercepts native file drops and broadcasts them to every webview listener; the chat
  // column owns a drop only when the topmost element belongs to it, never to a terminal or sheet.
  useEffect(() => {
    let alive = true;
    let off: (() => void) | undefined;
    const traceDrag = createDragTrace("composer2");
    try {
      getCurrentWebview().onDragDropEvent(ev => {
        void traceDrag(ev.payload);
        if (ev.payload.type === "leave") { setDropActive(false); return; }
        const at = dropPointToCss(ev.payload.position);
        const hit = document.elementFromPoint(at.x, at.y);
        const takes = composerTakesDrop(hit, dropTarget());
        if (ev.payload.type === "enter" || ev.payload.type === "over") {
          setDropActive(takes);
          return;
        }
        if (ev.payload.type !== "drop") return;
        setDropActive(false);
        traceDrop(`composer2 point=${at.x},${at.y} hit=${describeHit(hit)} takes=${takes} paths=${ev.payload.paths.length} pasteboard=-`);
        if (!takes) return;
        if (ev.payload.paths.length) attachPaths(ev.payload.paths);
        else void attachFromPasteboard();
      }).then(un => { if (alive) off = un; else un(); }).catch(() => {});
    } catch { /* no webview under this window (tests) */ }
    return () => { alive = false; off?.(); };
  }, [attachPaths, attachFromPasteboard]);

  // With native drag-drop disabled, or when a screenshot app supplies image data instead of a
  // path, the same chat target receives HTML5 events. Paste remains a separate textarea handler.
  useEffect(() => {
    const target = dropTarget();
    if (!target) return;
    let depth = 0;
    const enter = () => { depth += 1; setDropActive(true); };
    const over = (event: DragEvent) => {
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
      setDropActive(true);
    };
    const leave = () => { depth = Math.max(0, depth - 1); if (!depth) setDropActive(false); };
    const drop = (event: DragEvent) => {
      event.preventDefault();
      depth = 0;
      setDropActive(false);
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length) { saveAll(files); return; }
      const urls = (event.dataTransfer?.getData("text/uri-list") ?? "")
        .split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#") && line.startsWith("file:"));
      attachPaths(urls);
    };
    target.addEventListener("dragenter", enter);
    target.addEventListener("dragover", over);
    target.addEventListener("dragleave", leave);
    target.addEventListener("drop", drop);
    return () => {
      target.removeEventListener("dragenter", enter);
      target.removeEventListener("dragover", over);
      target.removeEventListener("dragleave", leave);
      target.removeEventListener("drop", drop);
    };
  }, [attachPaths, saveAll]);

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const { file, keepsText } = pastedImage(e.clipboardData);
    if (!file) return;
    if (!keepsText) e.preventDefault();
    saveAll([file]);
  };

  return {
    addPath: path => attach([path], null),
    chips, rootRef, dropActive, error, onPaste, pick: saveAll, restore: next => setChips(next),
    replaceImage: (id, path, annotation) => setChips(cs => cs.map(c => c.id === id ? { ...makeChip(id, path, null), annotation } : c)),
    remove: id => setChips(cs => removeChip(cs, id)),
    clear: () => setChips([]),
    serialize: draft => serializeForSend(chips, draft),
  };
}
