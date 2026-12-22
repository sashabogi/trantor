// #17761: a page's use of the microphone and camera: the live Stop and macOS's own no. The question
// itself is a native sheet (capture_macos.rs), so nothing in here can say yes.
import { Camera, Mic } from "lucide-react";
import { Button } from "../../ui/Button";
import { Icon as UIIcon } from "../../ui/Icon";
import { StatusGlyph } from "../../ui/StatusGlyph";
import { deviceWords, hostOf, type BrowserPage, type BrowserState, type CaptureDevices } from "./browserModel";
import type { BrowserView } from "./useBrowser";

const BAR = "flex min-h-[38px] shrink-0 flex-wrap items-center gap-2 border-b border-[var(--v2-warn-edge)] bg-[var(--v2-warn-panel)] px-2.5 py-1.5";
const WORDS = "min-w-0 flex-1 text-v2-body text-[var(--v2-text-2)]";

export function CaptureIcons({ devices, size = 12 }: { devices: CaptureDevices; size?: 12 | 14 }) {
  return <span role="img" aria-label={`Using your ${deviceWords(devices)}`} className="inline-flex shrink-0 items-center gap-0.5 text-[var(--v2-bad)]">
    {devices.camera && <UIIcon icon={Camera} size={size} aria-hidden />}
    {devices.microphone && <UIIcon icon={Mic} size={size} aria-hidden />}
  </span>;
}

/** The page to show in the toolbar: the one on screen first, then any other that still listens. */
export function capturingPage(state: BrowserState): BrowserPage | undefined {
  return state.pages.find(p => p.capture && p.id === state.active_page) ?? state.pages.find(p => p.capture);
}

export function CaptureStop({ page, onStop }: { page: BrowserPage; onStop: (page: string) => void }) {
  if (!page.capture) return null;
  const words = deviceWords(page.capture);
  return <Button size="sm" aria-label={`Stop the ${words}`} title={`${hostOf(page.url)} is using your ${words}`}
    icon={<CaptureIcons devices={page.capture} size={14} />} onClick={() => onStop(page.id)}>Stop</Button>;
}

export function CaptureDenied({ denied, commands }: { denied: CaptureDevices | null | undefined; commands: BrowserView["commands"] }) {
  if (!denied || (!denied.microphone && !denied.camera)) return null;
  return <div role="alert" className={BAR}>
    <StatusGlyph status="needs" size={14} />
    <span className={WORDS}>macOS does not let Trantor use your {deviceWords(denied)}. You can allow it in System Settings, then reload the page.</span>
    {denied.microphone && <Button size="sm" onClick={() => commands.deviceSettings("microphone")}>Open microphone settings</Button>}
    {denied.camera && <Button size="sm" onClick={() => commands.deviceSettings("camera")}>Open camera settings</Button>}
    <Button size="sm" onClick={commands.deviceDismiss}>Dismiss</Button>
  </div>;
}
