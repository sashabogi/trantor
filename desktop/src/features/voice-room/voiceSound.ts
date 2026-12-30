/** What the picture needs from a recording: how loud each bar of the ring is, and 16 bands of sound for every 60th of a second. */
export type VoiceSound = { seconds: number; bars: Float32Array; frames: Float32Array };

export const BARS = 240;
export const BANDS = 16;
/** One loudness, then the bands. */
export const ROW = BANDS + 1;
const RATE = 60;
const WINDOW = 2048;
const LOWEST_HZ = 90;
const HIGHEST_HZ = 6500;

/** In-place radix-2 transform of WINDOW values. */
function transform(re: Float32Array, im: Float32Array) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2, step = -2 * Math.PI / size;
    for (let k = 0; k < half; k++) {
      const c = Math.cos(step * k), s = Math.sin(step * k);
      for (let i = k; i < n; i += size) {
        const x = re[i + half] * c - im[i + half] * s, y = re[i + half] * s + im[i + half] * c;
        re[i + half] = re[i] - x; im[i + half] = im[i] - y;
        re[i] += x; im[i] += y;
      }
    }
  }
}

function measureFrame(samples: Float32Array, rate: number, at: number, row: Float32Array) {
  const re = new Float32Array(WINDOW), im = new Float32Array(WINDOW), from = Math.round(at * rate) - WINDOW / 2;
  let power = 0;
  for (let i = 0; i < WINDOW; i++) {
    const value = samples[from + i] ?? 0;
    power += value * value;
    re[i] = value * (.5 - .5 * Math.cos(2 * Math.PI * i / (WINDOW - 1)));
  }
  row[0] = Math.sqrt(power / WINDOW);
  transform(re, im);
  const width = Math.log(HIGHEST_HZ / LOWEST_HZ) / BANDS;
  for (let i = 1; i < WINDOW / 2; i++) {
    const band = Math.floor(Math.log(i * rate / WINDOW / LOWEST_HZ) / width);
    if (band >= 0 && band < BANDS) row[1 + band] += re[i] * re[i] + im[i] * im[i];
  }
}

/** Every column gets its own full scale, so that quiet high bands move the threads too. */
export function measureVoice(samples: Float32Array, rate: number): VoiceSound {
  const seconds = samples.length / rate, count = Math.floor(seconds * RATE) + 1;
  const frames = new Float32Array(count * ROW);
  for (let f = 0; f < count; f++) measureFrame(samples, rate, f / RATE, frames.subarray(f * ROW, (f + 1) * ROW));
  for (let column = 0; column < ROW; column++) {
    let most = 1e-9;
    for (let f = 0; f < count; f++) most = Math.max(most, frames[f * ROW + column]);
    // A band holds power, so .3 is the .6 of its amplitude.
    for (let f = 0; f < count; f++) frames[f * ROW + column] = (frames[f * ROW + column] / most) ** (column ? .3 : 1);
  }
  const bars = Float32Array.from({ length: BARS }, (_, i) => frames[Math.min(count - 1, Math.floor((i + .5) / BARS * count)) * ROW]);
  return { seconds, bars, frames };
}

/** The bands at a moment of the recording, silent outside it. */
export function voiceAt(sound: VoiceSound, seconds: number, into: Float32Array): Float32Array {
  const last = sound.frames.length / ROW - 1;
  if (seconds < 0 || seconds > sound.seconds) return into.fill(0);
  const place = Math.min(seconds * RATE, last), from = Math.floor(place), mix = place - from, to = Math.min(from + 1, last);
  for (let i = 0; i < ROW; i++) into[i] = sound.frames[from * ROW + i] * (1 - mix) + sound.frames[to * ROW + i] * mix;
  return into;
}
