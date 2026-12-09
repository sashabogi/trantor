// @vitest-environment happy-dom
// #14997: one interval for the whole window, 4 ticks a second, one write per subscriber per tick.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAppearance } from "./appearance";
import { MOTION_FRAMES, MOTION_TICK_MS, subscribeMotion } from "./motionTicker";

let focused = true;
let hiddenNow = false;
const unsubs: (() => void)[] = [];
const make = () => {
  const el = document.createElement("span");
  const sets = vi.spyOn(el, "setAttribute");
  document.body.append(el);
  unsubs.push(subscribeMotion(el));
  return { el, sets };
};
const frameOf = (el: HTMLElement) => el.getAttribute("data-frame");

beforeEach(() => {
  vi.useFakeTimers();
  focused = true; hiddenNow = false;
  vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hiddenNow });
  localStorage.clear();
  setAppearance({ vitality: "standard" });
});
afterEach(() => {
  unsubs.splice(0).forEach(u => u());
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("motion ticker", () => {
  it("runs one interval for many subscribers and writes each of them once per tick", () => {
    const spy = vi.spyOn(globalThis, "setInterval");
    const subs = [make(), make(), make()];
    expect(spy).toHaveBeenCalledTimes(1);
    subs.forEach(s => s.sets.mockClear());
    vi.advanceTimersByTime(MOTION_TICK_MS);
    subs.forEach(s => expect(s.sets).toHaveBeenCalledTimes(1));
    expect(new Set(subs.map(s => frameOf(s.el))).size).toBe(1);
  });

  it("never ticks faster than 4 a second and wraps the frame counter", () => {
    const a = make();
    a.sets.mockClear();
    vi.advanceTimersByTime(1000);
    expect(a.sets.mock.calls.length).toBeLessThanOrEqual(4);
    const seen = a.sets.mock.calls.map(c => Number(c[1]));
    vi.advanceTimersByTime(MOTION_TICK_MS * MOTION_FRAMES);
    expect(Math.max(...seen, ...a.sets.mock.calls.map(c => Number(c[1])))).toBeLessThan(MOTION_FRAMES);
  });

  it("stops when the window is hidden and resumes on the frame it left", () => {
    const a = make();
    vi.advanceTimersByTime(MOTION_TICK_MS * 3);
    hiddenNow = true;
    document.dispatchEvent(new Event("visibilitychange"));
    const held = frameOf(a.el);
    a.sets.mockClear();
    vi.advanceTimersByTime(2000);
    expect(a.sets).not.toHaveBeenCalled();
    expect(frameOf(a.el)).toBe(held);
    hiddenNow = false;
    document.dispatchEvent(new Event("visibilitychange"));
    vi.advanceTimersByTime(MOTION_TICK_MS);
    expect(a.sets).toHaveBeenCalled();
  });

  it("stops while another window has focus", () => {
    const a = make();
    focused = false;
    window.dispatchEvent(new Event("blur"));
    a.sets.mockClear();
    vi.advanceTimersByTime(2000);
    expect(a.sets).not.toHaveBeenCalled();
    focused = true;
    window.dispatchEvent(new Event("focus"));
    vi.advanceTimersByTime(MOTION_TICK_MS);
    expect(a.sets).toHaveBeenCalled();
  });

  it("stops and clears the frame in Calm, and starts again in Standard", () => {
    const a = make();
    vi.advanceTimersByTime(MOTION_TICK_MS);
    expect(frameOf(a.el)).not.toBeNull();
    setAppearance({ vitality: "calm" });
    expect(frameOf(a.el)).toBeNull();
    a.sets.mockClear();
    vi.advanceTimersByTime(2000);
    expect(a.sets).not.toHaveBeenCalled();
    setAppearance({ vitality: "standard" });
    vi.advanceTimersByTime(MOTION_TICK_MS);
    expect(a.sets).toHaveBeenCalled();
  });

  it("does not run in Lively, which keeps its own smooth CSS", () => {
    setAppearance({ vitality: "lively" });
    const a = make();
    vi.advanceTimersByTime(2000);
    expect(a.sets).not.toHaveBeenCalled();
  });

  it("clears the interval when the last subscriber leaves", () => {
    make();
    expect(vi.getTimerCount()).toBe(1);
    unsubs.splice(0).forEach(u => u());
    expect(vi.getTimerCount()).toBe(0);
  });
});
