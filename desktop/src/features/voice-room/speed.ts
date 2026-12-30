/** How evenly pictures came: milliseconds from one to the next. */
export type Speed = { pictures: number; median: number; slow: number; perSecond: number; work: number;
  /** Milliseconds from the sound to the bar that shows it, the middle one and where the largest 5% begin. Null where the sound card's clock can't be read. */
  behind: { median: number; slow: number } | null };
export const MEASURE_SECONDS = 10;

const at = (sorted: number[], share: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * share))];

/** `slow` is where the slowest 5% begin; `work` is the script's own median share of a picture. */
export function speedOf(gaps: number[], works: number[], delays: number[] = []): Speed | null {
  if (!gaps.length) return null;
  const sorted = [...gaps].sort((a, b) => a - b), total = gaps.reduce((sum, gap) => sum + gap, 0);
  const late = [...delays].sort((a, b) => a - b), far = delays.map(Math.abs).sort((a, b) => a - b);
  return { behind: late.length ? { median: at(late, .5), slow: at(far, .95) } : null, pictures: gaps.length, median: at(sorted, .5), slow: at(sorted, .95), perSecond: gaps.length * 1000 / total, work: at([...works].sort((a, b) => a - b), .5) ?? 0 };
}
