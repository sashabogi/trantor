import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import type { AttachmentInfo } from "../../shared/api/client";
import type { AttachmentChip, ImageAnnotation } from "../../features/chat/attachments";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { drawScreenshotPins, pinAt, pinLegend, type ScreenshotPin } from "./screenshotPinsModel";

export type ScreenshotPinsApi = {
  load(path: string): Promise<string>;
  save(image: HTMLImageElement, pins: ScreenshotPin[]): Promise<string>;
};
export const screenshotPinsApi: ScreenshotPinsApi = {
  async load(path) {
    const info = await invoke<AttachmentInfo | null>("attachment_info", { path, fullImage: true });
    if (!info?.thumb) throw new Error("This image cannot be opened for pins. Use a PNG, JPEG, GIF or WebP under 30 MB.");
    return info.thumb;
  },
  async save(image, pins) {
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image drawing is unavailable.");
    drawScreenshotPins(context, image, pins);
    const dataBase64 = canvas.toDataURL("image/png").split(",")[1];
    return invoke<string>("save_pasted_image", { dataBase64, kind: "image/png" });
  },
};

export function ScreenshotPins({ chip, onApply, onClose, api = screenshotPinsApi }: {
  chip: AttachmentChip; onApply: (path: string, legend: string, annotation: ImageAnnotation) => void; onClose: () => void; api?: ScreenshotPinsApi;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [pins, setPins] = useState<ScreenshotPin[]>(chip.annotation?.pins ?? []);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const image = useRef<HTMLImageElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    api.load(chip.annotation?.path ?? chip.path).then(value => { if (alive.current) setSrc(value); }, cause => { if (alive.current) setError(String(cause)); });
    return () => { alive.current = false; };
  }, [api, chip.path, chip.annotation?.path]);
  const apply = async () => {
    if (!image.current || !ready || !pins.length || busy) return;
    setBusy(true); setError(null);
    try {
      const path = await api.save(image.current, pins);
      if (alive.current) {
        const name = chip.annotation?.name ?? chip.name;
        onApply(path, pinLegend(name, pins), { path: chip.annotation?.path ?? chip.path, name, pins });
        onClose();
      }
    } catch (cause) { if (alive.current) setError(String(cause)); }
    finally { if (alive.current) setBusy(false); }
  };
  return createPortal(<div className="v2-root"><Dialog title="Screenshot pins" size="wide" onClose={onClose} description="Click the screenshot to place numbered pins. Add a short description for each pin."
    footer={<><Button onClick={onClose}>Cancel</Button><Button onClick={() => setPins(p => p.slice(0, -1))} disabledReason={busy ? "Saving screenshot" : !pins.length ? "Place a pin first" : null}>Undo pin</Button><Button variant="primary" busy={busy} onClick={() => void apply()} disabledReason={!ready || !pins.length ? "Place a pin to apply" : null}>Apply pins</Button></>}>
    {error && <p role="alert" className="text-v2-body text-[var(--v2-bad)]">{error}</p>}
    {!src && !error && <p role="status" className="text-v2-body text-[var(--v2-muted)]">Loading screenshot…</p>}
    {src && <div className="relative inline-block max-w-full self-start">
      <img ref={image} src={src} alt="Screenshot to annotate" role="button" tabIndex={0} aria-label="Place a pin on screenshot" draggable={false} className="block max-h-[50vh] max-w-full cursor-crosshair" onLoad={() => setReady(true)} onError={() => { setReady(false); setError("The screenshot could not be decoded."); }}
        onKeyDown={event => {
          if (ready && !busy && (event.key === "Enter" || event.key === " ")) {
            event.preventDefault(); setPins(p => [...p, pinAt(1, 1, 2, 2)]);
          }
        }}
        onClick={event => {
          if (!ready || busy) return;
          const rect = event.currentTarget.getBoundingClientRect();
          if (rect.width && rect.height) setPins(p => [...p, pinAt(event.clientX - rect.left, event.clientY - rect.top, rect.width, rect.height)]);
        }} />
      {pins.map((pin, index) => <span key={index} className="pointer-events-none absolute flex h-7 w-7 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-full border-2 border-white bg-red-700 text-v2-body font-bold text-white"
        style={{ left: `${pin.x * 100}%`, top: `${pin.y * 100}%` }}>{index + 1}</span>)}
    </div>}
    <div className="flex flex-col gap-2 py-2">{pins.map((pin, index) => <label key={index} className="flex items-center gap-2 text-v2-body">Pin {index + 1}
      <input aria-label={`Pin ${index + 1} description`} value={pin.label} disabled={busy} className="min-w-0 flex-1 rounded border border-[var(--v2-control-edge)] bg-[var(--v2-panel)] px-2 py-1"
        onChange={event => setPins(p => p.map((entry, i) => i === index ? { ...entry, label: event.target.value } : entry))} />
    </label>)}</div>
  </Dialog></div>, document.body);
}
