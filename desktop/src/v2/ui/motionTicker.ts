// #14997: the one clock for every looping cue in Standard vitality. A running CSS animation keeps WebKit
// scheduling rendering work even between steps, so Standard runs no CSS loop at all: this module advances one frame
// counter 4 times a second and writes it to each subscribed element as `data-frame`, and theme.css poses the cue.
import { useEffect, useState } from "react";
import { getAppearance, subscribeAppearance } from "./appearance";

/** Frames in one cycle; every cue's poses are written out for 0..FRAMES-1. */
export const MOTION_FRAMES = 8;
/** 4 ticks a second, the most the window ever does for looping motion. */
export const MOTION_TICK_MS = 250;

const targets = new Set<HTMLElement>();
let timer: ReturnType<typeof setInterval> | undefined;
let unwatch: (() => void) | undefined;
let frame = 0;

function write(el: HTMLElement) { el.setAttribute("data-frame", String(frame)); }

function tick() {
  frame = (frame + 1) % MOTION_FRAMES;
  targets.forEach(write);
}

/** Runs while something is subscribed, Standard vitality has motion on, and the window is visible and focused. */
function sync() {
  const a = getAppearance();
  const standard = a.vitality === "standard" && a.motionEnabled;
  const run = targets.size > 0 && standard && !a.hidden && !a.blurred;
  if (run && timer === undefined) { targets.forEach(write); timer = setInterval(tick, MOTION_TICK_MS); }
  if (!run && timer !== undefined) { clearInterval(timer); timer = undefined; }
  // Calm and reduced motion hold the still pose; hidden or blurred only pause on the frame they reached.
  if (!standard) targets.forEach(el => el.removeAttribute("data-frame"));
}

/** Subscribe an element to the shared frame counter; returns the unsubscribe. */
export function subscribeMotion(el: HTMLElement): () => void {
  targets.add(el);
  if (targets.size === 1) unwatch = subscribeAppearance(sync);
  sync();
  if (timer !== undefined) write(el);
  return () => {
    targets.delete(el);
    el.removeAttribute("data-frame");
    if (targets.size > 0) return;
    unwatch?.();
    unwatch = undefined;
    sync();
  };
}

/** A ref callback for the element that wears a looping cue; pass `active` false while it has nothing to show. */
export function useMotionFrame<T extends HTMLElement>(active = true): (el: T | null) => void {
  const [el, setEl] = useState<T | null>(null);
  useEffect(() => (el && active ? subscribeMotion(el) : undefined), [el, active]);
  return setEl;
}
