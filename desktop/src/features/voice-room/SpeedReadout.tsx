import type { Speed } from "./speed";

export type Sizes = { canvas: number; width: number; height: number; density: number };
const ms = (value: number) => `${value.toFixed(1)} ms`;

export function SpeedReadout({ now, result, measuring, sizes, onMeasure }: { now: number; result: Speed | null; measuring: boolean; sizes: Sizes | null; onMeasure: () => void }) {
  return <section className="voice-speed" aria-label="Speed">
    <p>{now} pictures in the last second</p>
    {sizes && <p>Canvas {sizes.canvas} by {sizes.canvas} pixels, window {sizes.width} by {sizes.height}, {sizes.density} pixels per point</p>}
    {result && <p role="status">{result.perSecond.toFixed(1)} a second over {result.pictures} pictures: median {ms(result.median)}, slowest 5% from {ms(result.slow)}, script {ms(result.work)}</p>}
    {result && <p>{result.behind ? `The bars come ${ms(result.behind.median)} after the sound, the furthest 5% from ${ms(result.behind.slow)}` : "The sound's own clock can't be read here, so the delay isn't known"}</p>}
    <button type="button" aria-disabled={measuring} onClick={() => { if (!measuring) onMeasure(); }}>{measuring ? "Measuring for 10 seconds…" : "Measure while speaking"}</button>
  </section>;
}
