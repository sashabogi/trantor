// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { APPEARANCE_STORAGE_KEY, getAppearance, mountAppearance, observeMotionVisibility, setAppearance, subscribeAppearance } from "./appearance";
import { stubMemoryStorage } from "./memoryStorage.testkit";

const media = new Map<string, MediaQueryList>();
let cleanups: Array<() => void>;
beforeEach(() => {
  cleanups = [];
  stubMemoryStorage();
  const match = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation(query => {
    const list = match(query);
    Object.defineProperty(list, "matches", { configurable: true, value: false });
    media.set(query, list);
    return list;
  });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
});
afterEach(() => { cleanups.reverse().forEach(cleanup => cleanup()); media.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const mount = () => { cleanups.push(mountAppearance()); };
function preference(query: string, matches: boolean) {
  const list = media.get(query)!;
  Object.defineProperty(list, "matches", { configurable: true, value: matches });
  list.dispatchEvent(new Event("change"));
}

it("defaults to standard and persists local density/vitality across mounts", () => {
  const unmount = mountAppearance();
  expect(getAppearance().density).toBe("standard");
  expect(getAppearance().vitality).toBe("standard");
  setAppearance({ density: "comfortable", vitality: "calm" });
  expect(document.documentElement.dataset.motion).toBe("off");
  expect(document.documentElement.dataset.density).toBe("comfortable");
  unmount();
  mount();
  expect(getAppearance().vitality).toBe("calm");
  expect(JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY)!)).toEqual({ density: "comfortable", vitality: "calm" });
});

it("changes shared spacing and leading with the selected density", () => {
  const style = document.createElement("style");
  style.textContent = readFileSync("src/v2/ui/appearance.css", "utf8");
  document.head.append(style);
  cleanups.push(() => style.remove());
  mount();
  for (const [density, space, leading] of [["compact", "6px", "1.25"], ["standard", "8px", "1.35"], ["comfortable", "12px", "1.5"]] as const) {
    setAppearance({ density });
    const computed = getComputedStyle(document.documentElement);
    expect(computed.getPropertyValue("--v2-density-space").trim()).toBe(space);
    expect(computed.getPropertyValue("--v2-density-leading").trim()).toBe(leading);
  }
});

it("lets Reduce Motion override Lively and restores the saved mode when it clears", () => {
  mount();
  setAppearance({ vitality: "lively" });
  preference("(prefers-reduced-motion: reduce)", true);
  expect(getAppearance()).toMatchObject({ vitality: "lively", reducedMotion: true, motionEnabled: false });
  expect(document.documentElement.dataset.motion).toBe("off");
  preference("(prefers-reduced-motion: reduce)", false);
  expect(getAppearance().motionEnabled).toBe(true);
});

it("exposes contrast/transparency overrides and pauses hidden windows without changing vitality", () => {
  mount();
  preference("(prefers-contrast: more)", true);
  preference("(prefers-reduced-transparency: reduce)", true);
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  document.dispatchEvent(new Event("visibilitychange"));
  expect(document.documentElement.dataset).toMatchObject({ contrast: "more", transparency: "reduced", appearanceHidden: "true", motion: "on" });
  Object.defineProperty(document, "hidden", { configurable: true, value: false });
  document.dispatchEvent(new Event("visibilitychange"));
  expect(document.documentElement.dataset.appearanceHidden).toBe("false");
});

it("shares OS listeners and notifies all subscribers once per effective change", () => {
  const first = vi.fn();
  const second = vi.fn();
  const stopFirst = subscribeAppearance(first);
  const stopSecond = subscribeAppearance(second);
  expect(window.matchMedia).toHaveBeenCalledTimes(3);
  const list = media.get("(prefers-reduced-motion: reduce)")!;
  const remove = vi.spyOn(list, "removeEventListener");
  setAppearance({ density: "compact" });
  expect(first).toHaveBeenCalledOnce();
  expect(second).toHaveBeenCalledOnce();
  stopFirst();
  expect(remove).not.toHaveBeenCalled();
  stopSecond();
  expect(remove).toHaveBeenCalledOnce();
});

it("ignores malformed storage and adopts changes from another window", () => {
  localStorage.setItem(APPEARANCE_STORAGE_KEY, "not json");
  mount();
  expect(getAppearance().density).toBe("standard");
  localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ density: "compact", vitality: "calm" }));
  window.dispatchEvent(new StorageEvent("storage", { key: APPEARANCE_STORAGE_KEY }));
  expect(getAppearance()).toMatchObject({ density: "compact", vitality: "calm", motionEnabled: false });
  localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ density: "tiny", vitality: "flashing" }));
  window.dispatchEvent(new StorageEvent("storage", { key: APPEARANCE_STORAGE_KEY }));
  expect(getAppearance()).toMatchObject({ density: "standard", vitality: "standard" });
});

it("applies preferences even when storage is unavailable", () => {
  mount();
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("Storage denied"); });
  setAppearance({ vitality: "calm" });
  expect(getAppearance().motionEnabled).toBe(false);
});

it("observes offscreen motion instances and disconnects on cleanup", () => {
  const observe = vi.spyOn(IntersectionObserver.prototype, "observe");
  const disconnect = vi.spyOn(IntersectionObserver.prototype, "disconnect");
  const element = document.createElement("div");
  const stop = observeMotionVisibility(element);
  expect(observe).toHaveBeenCalledWith(element);
  element.dataset.motionVisible = "false";
  stop();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(element.dataset.motionVisible).toBeUndefined();
});
