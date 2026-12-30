/** Names stand between the longest voice bar (1.65 ball radii out) and the arcs of the outer ring (2.04). */
export const LABEL_SIZE = .15;
const UPPER = 1.77, LOWER = 1.88;
export const LEAST_PARTS = 5;
/** A little air to the next name. */
const FILLED = .9;

const point = (turn: number, radius: number) => `${(Math.sin(turn * 2 * Math.PI) * radius).toFixed(4)} ${(-Math.cos(turn * 2 * Math.PI) * radius).toFixed(4)}`;
const isLow = (middle: number) => middle > .25 && middle < .75;
const place = (index: number, count: number) => { const parts = Math.max(count, LEAST_PARTS), middle = index / parts; return { parts, middle, low: isLow(middle), radius: isLow(middle) ? LOWER : UPPER }; };

/** The part's stretch of the circle. In the lower half it runs the other way, so that no name stands on its head. */
export function namePath(index: number, count: number): string {
  const { parts, middle, low, radius } = place(index, count), half = .5 / parts;
  const from = low ? middle + half : middle - half, to = low ? middle - half : middle + half;
  return `M${point(from, radius)}A${radius} ${radius} 0 0 ${low ? 0 : 1} ${point(to, radius)}`;
}

// Widths of the interface font in its bold cut, in parts of its size, rounded up.
const NARROW = /[iljftrI1.,:;'|!()\- ]/, WIDE = /[mwMW@%]/;
const widthOf = (text: string) => [...text].reduce((sum, letter) => sum + (NARROW.test(letter) ? .42 : WIDE.test(letter) ? .95 : /[A-Z]/.test(letter) ? .74 : .64), 0) * LABEL_SIZE;

/** The name as it fits beside its time, shortened at its end. The time is never shortened. */
export function shortName(name: string, time: string, index: number, count: number): string {
  const { parts, radius } = place(index, count), room = 2 * Math.PI * radius / parts * FILLED - widthOf(time ? ` ${time}` : "");
  if (widthOf(name) <= room) return name;
  let letters = [...name];
  while (letters.length > 1 && widthOf(`${letters.join("")}…`) > room) letters = letters.slice(0, -1);
  return `${letters.join("").replace(/[-_. ]+$/, "")}…`;
}
