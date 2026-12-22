// Stick-to-bottom for the transcript (#6697): the view follows new content only while it is
// already at the bottom. Scrolling up unpins it and it stays put; a jump-to-latest button
// brings you back and re-pins. Pure geometry check, so it is testable without a DOM.

/** How far from the foot still counts as "at the bottom". A smooth scroll settles a pixel or two
 *  short, and the operator nudging the wheel a hair must not silently unpin them. */
export const PIN_THRESHOLD_PX = 40;

/** A scroll this soon after the reader's wheel, touch or key is theirs, even mid-layout. */
export const READER_INPUT_MS = 500;
/** A scrollbar drag sends one pointerdown and then only scrolls. */
export const READER_DRAG_MS = 5000;
/** Bubbles from a turn the reader asked to be taken to, e.g. a click in the prompt timeline. */
export const READER_JUMP_EVENT = "trantor:reader-jump";
/** How long after the app places the view the browser can still move it for late layout. */
export const LAYOUT_SETTLE_MS = 1000;

export type ScrollMetrics = { scrollHeight: number; scrollTop: number; clientHeight: number };

/** True when the viewport sits within the threshold of the foot — content shorter than the
 *  viewport is always pinned (there is nowhere else to be). */
export function isPinned(m: ScrollMetrics, threshold = PIN_THRESHOLD_PX): boolean {
  return m.scrollHeight - m.scrollTop - m.clientHeight <= threshold;
}
