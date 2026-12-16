import type { JsonValue } from "../../../shared/api/client";
import { DEVICE_PRESETS, type BrowserDevice } from "./browserModel";

export type DeviceGroup = "Desktop" | "Tablet" | "Phone";
const key = (project: string) => `trantor.browser.device.${project}`;
export function deviceChoice(device: BrowserDevice | null): DeviceGroup {
  if (!device?.mobile) return "Desktop";
  return Math.min(device.w, device.h) >= 600 ? "Tablet" : "Phone";
}
export function rememberDevice(project: string, device: BrowserDevice | null): void {
  try { localStorage.setItem(key(project), JSON.stringify(device)); }
  catch { /* Emulation remains available when preference storage is unavailable. */ }
}
export function rememberedDevice(project: string): BrowserDevice | null | undefined {
  try {
    const saved = localStorage.getItem(key(project));
    if (saved === "Desktop") return null;
    if (saved === "Phone") return DEVICE_PRESETS[0];
    if (saved === "Tablet") return DEVICE_PRESETS[3];
    if (!saved) return undefined;
    const value: JsonValue = JSON.parse(saved);
    if (value === null) return null;
    if (!(value instanceof Object) || Array.isArray(value)) return undefined;
    const { name, w, h, mobile } = value;
    // SAFETY: preferences are untrusted JSON; accept only complete, positive integer device sizes.
    // oxlint-disable-next-line anti-slop/no-runtime-typeof
    if (typeof name !== "string" || typeof w !== "number" || typeof h !== "number" || typeof mobile !== "boolean") return undefined;
    if (!Number.isSafeInteger(w) || !Number.isSafeInteger(h) || w < 50 || w > 10000 || h < 50 || h > 10000) return undefined;
    return { name, w, h, mobile };
  } catch { return undefined; }
}
