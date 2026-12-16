import { DEVICE_PRESETS, type BrowserDevice } from "./browserModel";

export const DEVICE_CHOICES = [
  { label: "Desktop", device: null },
  { label: "Tablet", device: DEVICE_PRESETS[3] },
  { label: "Phone", device: DEVICE_PRESETS[0] },
] as const;
const key = (project: string) => `trantor.browser.device.${project}`;
export function deviceChoice(device: BrowserDevice | null): string | undefined {
  return DEVICE_CHOICES.find(choice => choice.device === null ? device === null
    : device?.w === choice.device.w && device?.h === choice.device.h && device?.mobile === choice.device.mobile)?.label;
}
export function rememberDevice(project: string, device: BrowserDevice | null): void {
  try { localStorage.setItem(key(project), deviceChoice(device) ?? ""); }
  catch { /* Emulation remains available when preference storage is unavailable. */ }
}
export function rememberedDevice(project: string): BrowserDevice | null | undefined {
  try { return DEVICE_CHOICES.find(choice => choice.label === localStorage.getItem(key(project)))?.device; }
  catch { return undefined; }
}
