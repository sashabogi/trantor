import { useSyncExternalStore } from "react";
import "./appearance.css";

export type Density = "compact" | "standard" | "comfortable";
export type Vitality = "calm" | "standard" | "lively";
export type AppearancePreferences = { density: Density; vitality: Vitality };
export type Appearance = AppearancePreferences & {
  reducedMotion: boolean;
  increasedContrast: boolean;
  reducedTransparency: boolean;
  hidden: boolean;
  /** #14997: the window is on screen but another app or window holds focus; looping motion rests until it returns. */
  blurred: boolean;
  motionEnabled: boolean;
};
export const APPEARANCE_STORAGE_KEY = "trantor.appearance";
const defaults: AppearancePreferences = { density: "standard", vitality: "standard" };
const server: Appearance = { ...defaults, reducedMotion: false, increasedContrast: false, reducedTransparency: false, hidden: false, blurred: false, motionEnabled: true };
let snapshot = server;
const listeners = new Set<() => void>();
let stop: (() => void) | undefined;

function readPreferences(): AppearancePreferences {
  try {
    // SAFETY: persisted data is untrusted; only the literal preferences below are accepted.
    const value = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) ?? "null") as Partial<AppearancePreferences> | null;
    return {
      density: value?.density === "compact" || value?.density === "comfortable" ? value.density : "standard",
      vitality: value?.vitality === "calm" || value?.vitality === "lively" ? value.vitality : "standard",
    };
  } catch { return defaults; }
}

function publish(next: Appearance) {
  if (Object.keys(server).every(key => {
    // SAFETY: these keys come from the complete Appearance default record above.
    const field = key as keyof Appearance;
    return next[field] === snapshot[field];
  })) return;
  snapshot = next;
  listeners.forEach(listener => listener());
}

function start() {
  const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const contrast = window.matchMedia("(prefers-contrast: more)");
  const transparency = window.matchMedia("(prefers-reduced-transparency: reduce)");
  const update = () => publish({ ...snapshot, reducedMotion: motion.matches, increasedContrast: contrast.matches,
    reducedTransparency: transparency.matches, hidden: document.hidden, blurred: !document.hasFocus(), motionEnabled: snapshot.vitality !== "calm" && !motion.matches });
  const storage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== APPEARANCE_STORAGE_KEY) return;
    const preferences = readPreferences();
    publish({ ...snapshot, ...preferences, motionEnabled: preferences.vitality !== "calm" && !motion.matches });
  };
  snapshot = { ...snapshot, ...readPreferences() };
  for (const media of [motion, contrast, transparency]) media.addEventListener("change", update);
  document.addEventListener("visibilitychange", update);
  window.addEventListener("focus", update);
  window.addEventListener("blur", update);
  window.addEventListener("storage", storage);
  update();
  return () => {
    for (const media of [motion, contrast, transparency]) media.removeEventListener("change", update);
    document.removeEventListener("visibilitychange", update);
    window.removeEventListener("focus", update);
    window.removeEventListener("blur", update);
    window.removeEventListener("storage", storage);
  };
}

export function subscribeAppearance(listener: () => void) {
  if (!stop) stop = start();
  listeners.add(listener);
  return () => { listeners.delete(listener); if (!listeners.size) { stop?.(); stop = undefined; } };
}
export const getAppearance = () => snapshot;
export function useAppearance() { return useSyncExternalStore(subscribeAppearance, getAppearance, () => server); }

export function setAppearance(preferences: Partial<AppearancePreferences>) {
  const next = { density: preferences.density ?? snapshot.density, vitality: preferences.vitality ?? snapshot.vitality };
  try { localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(next)); } catch { /* Storage may be unavailable; preferences still apply for this window. */ }
  publish({ ...snapshot, ...next, motionEnabled: next.vitality !== "calm" && !snapshot.reducedMotion });
}

/** Mount once from ShellV2; Settings and animation consumers share the same subscription. */
export function mountAppearance(element: HTMLElement = document.documentElement) {
  const keys = ["density", "vitality", "motion", "contrast", "transparency", "appearanceHidden", "appearanceBlurred"] as const;
  const previous = keys.map(key => element.dataset[key]);
  const apply = () => {
    element.dataset.density = snapshot.density;
    element.dataset.vitality = snapshot.vitality;
    element.dataset.motion = snapshot.motionEnabled ? "on" : "off";
    element.dataset.contrast = snapshot.increasedContrast ? "more" : "normal";
    element.dataset.transparency = snapshot.reducedTransparency ? "reduced" : "normal";
    element.dataset.appearanceHidden = String(snapshot.hidden);
    element.dataset.appearanceBlurred = String(snapshot.blurred);
  };
  const unsubscribe = subscribeAppearance(apply);
  apply();
  return () => { unsubscribe(); keys.forEach((key, i) => { if (previous[i] === undefined) delete element.dataset[key]; else element.dataset[key] = previous[i]; }); };
}

/** Pause offscreen instances without unmounting or restarting one-shot arrivals. */
export function observeMotionVisibility(element: HTMLElement) {
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (entry.target === element) element.dataset.motionVisible = String(entry.isIntersecting);
  });
  element.dataset.motionVisible = "false";
  observer.observe(element);
  return () => { observer.disconnect(); delete element.dataset.motionVisible; };
}
