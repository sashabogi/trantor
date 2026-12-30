import { measureVoice, type VoiceSound } from "./voiceSound";

export type Playing = { sound: VoiceSound; /** Seconds of the sentence that have left the speaker. */ heard: () => number;
  /** The same asked from the sound card's own clock, for a moment of the page's clock. Null where it can't be read. */
  sounding?: (at: number) => number | null; stop: () => void };
export type Player = { play: (options: { again: boolean; onEnd: () => void }) => Promise<Playing>; close: () => void };

const FADE = .04;

/** Safari has no outputLatency before 18.4; baseLatency is the part it does know. */
const latency = (context: AudioContext) => context.outputLatency || context.baseLatency || 0;

/** Plays one recording. The picture asks `heard`, so sound and movement have one clock. */
export function createPlayer(url: string): Player {
  let context: AudioContext | null = null, loaded: Promise<{ buffer: AudioBuffer; sound: VoiceSound }> | null = null, running: (() => void) | null = null;
  const load = async (audio: AudioContext) => {
    const answer = await fetch(url);
    if (!answer.ok) throw new Error(`The recording could not be read (${answer.status}).`);
    const buffer = await audio.decodeAudioData(await answer.arrayBuffer());
    return { buffer, sound: measureVoice(buffer.getChannelData(0), buffer.sampleRate) };
  };
  return {
    async play({ again, onEnd }) {
      running?.();
      const audio = context ??= new AudioContext();
      // Called inside the click, before any wait: WebKit only lets a click start sound.
      const awake = audio.resume();
      loaded ??= load(audio);
      const { buffer, sound } = await loaded.catch(error => { loaded = null; throw error; });
      await awake;
      const source = audio.createBufferSource(), gain = audio.createGain();
      source.buffer = buffer; source.loop = again;
      source.connect(gain).connect(audio.destination);
      const start = audio.currentTime + .02;
      let ended = false;
      const over = () => { if (!ended) { ended = true; running = null; onEnd(); } };
      source.onended = over;
      source.start(start);
      const heard = () => {
        const seconds = Math.max(0, audio.currentTime - start - latency(audio));
        return again ? seconds % buffer.duration : Math.min(seconds, buffer.duration);
      };
      const sounding = (at: number) => {
        const { contextTime, performanceTime } = audio.getOutputTimestamp?.() ?? {};
        return contextTime && performanceTime ? contextTime + (at - performanceTime) / 1000 - start : null;
      };
      const stop = () => {
        if (ended) return;
        ended = true; running = null;
        gain.gain.setValueAtTime(1, audio.currentTime);
        gain.gain.linearRampToValueAtTime(0, audio.currentTime + FADE);
        source.stop(audio.currentTime + FADE);
      };
      running = stop;
      return { sound, heard, sounding, stop };
    },
    close() { running?.(); void context?.close().catch(() => {}); context = null; loaded = null; },
  };
}
