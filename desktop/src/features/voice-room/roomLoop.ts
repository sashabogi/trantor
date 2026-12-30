import type { Playing } from "./player";
import type { Part, RoomRenderer } from "./roomRenderer";
import { BARS, ROW, voiceAt } from "./voiceSound";

export type RoomState = "rest" | "speaking" | "stopped";
/** At rest the drift is slow enough for 12 pictures a second, and it ends when nobody has touched anything for a while. */
export const REST_GAP_MS = 1000 / 12;
export const LONELY_MS = 30_000;
const TOUCHES = ["pointermove", "pointerdown", "keydown", "wheel"] as const;
const LIT = { rest: 0, speaking: 1, stopped: .25 } satisfies Record<RoomState, number>;
const START_TIME = 1.7;

export type LoopOptions = {
  /** Reduced motion: the ball stands still, the ring still writes. */
  still: () => boolean;
  /** After every picture: milliseconds since the one before, what drawing it took here, and how far the picture before it was behind the sound. */
  onPicture?: (gap: number, work: number, behind: number | null) => void;
};
export type RoomLoop = { speak: (playing: Playing) => void; stop: () => void; rest: () => void; setParts: (parts: Part[]) => void; refresh: () => void; dispose: () => void };

/** The shader lights a bar over 2.5 bars, so the newest one that can be seen is this far behind the pen. */
const PEN = 1.25;
/** Milliseconds from the sound to its bar. A picture is on the display when the next one begins, and that is when the sound card is asked. */
export function behindSound(playing: Playing, written: number, shownAt: number): number | null {
  const now = playing.sounding?.(shownAt) ?? null, { seconds } = playing.sound;
  if (now === null || written <= PEN / BARS || written >= 1) return null;
  const apart = now - (written - PEN / BARS) * seconds;
  // While it is measured the sentence starts over, so only the place within it counts.
  return (apart - Math.round(apart / seconds) * seconds) * 1000;
}

/** Asks for pictures only while something moves and the window can be seen. */
export function createRoomLoop(renderer: RoomRenderer, { still, onPicture }: LoopOptions): RoomLoop {
  const voice = new Float32Array(ROW);
  let state: RoomState = "rest", playing: Playing | null = null, parts: Part[] = [];
  let time = START_TIME, lit = 0, keep = 0, written = 0, last = 0, frame = 0, drift = 1, touched = performance.now(), asleep = false, timer: ReturnType<typeof setTimeout> | undefined, gone = false;
  const toward = (from: number, to: number, seconds: number, rate: number) => to + (from - to) * Math.exp(-seconds * rate);
  const move = (seconds: number) => {
    lit = toward(lit, LIT[state], seconds, state === "speaking" ? 9 : 4);
    if (state === "speaking" && playing) {
      const heard = playing.heard();
      written = heard / playing.sound.seconds; keep = 1;
      if (still()) voice.fill(0); else voiceAt(playing.sound, heard, voice);
    } else {
      for (let i = 0; i < ROW; i++) voice[i] *= Math.exp(-seconds * 7);
      if (state === "rest") keep = toward(keep, 0, seconds, 2.5);
    }
    // The drift slows down and starts again softly, so standing still and waking have no jump.
    drift = toward(drift, state === "speaking" || state === "rest" && !lonely() ? 1 : 0, seconds, 1.6);
    if (!still()) time += seconds * drift * (.3 + .7 * lit);
  };
  const lonely = () => performance.now() - touched > LONELY_MS;
  const settled = () => Math.abs(lit - LIT[state]) < .004 && voice[0] < .004 && (state === "stopped" ? drift < .02 : keep < .004);
  const ended = () => settled() && (state === "stopped" || still() || lonely() && drift < .02);
  const ask = () => {
    clearTimeout(timer); cancelAnimationFrame(frame);
    if (gone || document.visibilityState === "hidden") return;
    if (state === "rest" && settled()) timer = setTimeout(() => { frame = requestAnimationFrame(draw); }, REST_GAP_MS - 12);
    else frame = requestAnimationFrame(draw);
  };
  function draw(now: number) {
    const gap = now - last;
    if (state === "rest" && settled() && gap < REST_GAP_MS - 1) { frame = requestAnimationFrame(draw); return; }
    last = now;
    const behind = state === "speaking" && playing ? behindSound(playing, written, now) : null;
    move(Math.min(.1, Math.max(0, gap / 1000)));
    const begun = performance.now();
    renderer.draw({ time, voice, written, keep, lit, parts });
    onPicture?.(gap, performance.now() - begun, behind);
    asleep = state !== "speaking" && ended();
    if (asleep) return;
    ask();
  }
  const wake = () => { last = performance.now(); asleep = false; ask(); };
  const touch = () => { touched = performance.now(); if (asleep && state === "rest" && !still()) wake(); };
  const enter = (next: RoomState, from: Playing | null) => { state = next; playing = from; if (from) written = 0; touched = performance.now(); wake(); };
  for (const name of TOUCHES) window.addEventListener(name, touch, { passive: true });
  document.addEventListener("visibilitychange", wake);
  wake();
  return {
    speak: next => { renderer.setBars(next.sound.bars); enter("speaking", next); },
    stop: () => enter("stopped", null),
    rest: () => enter("rest", null),
    setParts: next => { parts = next; wake(); },
    refresh: wake,
    dispose: () => { gone = true; clearTimeout(timer); for (const name of TOUCHES) window.removeEventListener(name, touch); cancelAnimationFrame(frame); document.removeEventListener("visibilitychange", wake); },
  };
}
