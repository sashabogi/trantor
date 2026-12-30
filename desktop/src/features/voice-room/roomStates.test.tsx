// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubClient } from "../../shared/api/client";
import { createPlayer } from "./player";
import { VoiceRoom } from "./VoiceRoom";

type Sink = Record<string, never>;
/** A sound card whose clock the test moves by hand. */
class Card {
  static last: Card;
  static ended: (() => void) | null = null;
  currentTime = 5; outputLatency = .03; baseLatency = .01; destination = {};
  constructor() { Card.last = this; }
  resume = async () => {};
  close = async () => {};
  decodeAudioData = async () => ({ duration: 2, sampleRate: 24_000, getChannelData: () => new Float32Array(48_000).fill(.2) });
  getOutputTimestamp = () => ({ contextTime: this.currentTime - .03, performanceTime: 1000 });
  createGain = () => ({ gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect: (to: Sink) => to });
  createBufferSource = () => {
    const source = { buffer: null, loop: false, start() {}, stop() {}, connect: (to: Sink) => to, set onended(over: () => void) { Card.ended = over; } };
    return source;
  };
}
beforeEach(() => {
  vi.stubGlobal("AudioContext", Card); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", async () => new Response(new ArrayBuffer(8)));
  const held = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => void held.set(key, value), removeItem: (key: string) => void held.delete(key) });
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("the sound's clock", () => {
  it("counts only what has left the speaker, by the sound card's own time", async () => {
    const playing = await createPlayer("sample.wav").play({ again: false, onEnd() {} });
    expect(playing.heard()).toBe(0);
    // It begins .02 s after the call, and needs .03 s to the speaker.
    Card.last.currentTime = 5.55; expect(playing.heard()).toBeCloseTo(.5, 6); expect(playing.sounding?.(1000)).toBeCloseTo(.5, 6); expect(playing.sounding?.(1016)).toBeCloseTo(.516, 6);
    Card.last.currentTime = 9; expect(playing.heard()).toBe(2);
  });
  it("starts over with the sentence while it is measured", async () => {
    const playing = await createPlayer("sample.wav").play({ again: true, onEnd() {} });
    Card.last.currentTime = 7.55; expect(playing.heard()).toBeCloseTo(.5, 6);
  });
  it("says nothing where the sound card's clock can't be read", async () => {
    const playing = await createPlayer("sample.wav").play({ again: false, onEnd() {} });
    Card.last.getOutputTimestamp = () => ({ contextTime: 0, performanceTime: 0 });
    expect(playing.sounding?.(1000)).toBeNull();
  });
});

describe("the room's states", () => {
  let host: HTMLElement, root: Root;
  const state = () => host.querySelector("dialog")?.dataset.state, note = () => host.querySelector(".voice-note")?.textContent, sentence = () => host.querySelector(".voice-sentence")?.textContent;
  const button = (name: string) => [...host.querySelectorAll("button")].find(one => one.textContent === name)!;
  const press = (name: string) => act(async () => { button(name).click(); await new Promise(resolve => setTimeout(resolve, 20)); });
  beforeEach(async () => {
    mockIPC(() => ({ status: 404, body: "" }));
    host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
    await act(async () => { root.render(<VoiceRoom client={new HubClient("http://hub.test")} states={{}} needsYou={1} onOpen={() => {}} onClose={() => {}} />); });
  });
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
  it("goes from rest to speaking to stopped, and back to rest when the sentence is over", async () => {
    expect([state(), sentence(), note()]).toEqual(["rest", "One thing waits for you", ""]); expect(button("Stop").getAttribute("aria-disabled")).toBe("true");
    await press("Play"); expect([state(), sentence(), note()]).toEqual(["speaking", "Five projects are working.", "Sample recording"]); expect(button("Play").getAttribute("aria-disabled")).toBe("true");
    await press("Stop"); expect([state(), note()]).toEqual(["stopped", "Stopped"]);
    await press("Play"); expect(state()).toBe("speaking");
    await act(async () => { Card.ended?.(); }); expect([state(), sentence()]).toEqual(["rest", "One thing waits for you"]);
  });
  it("says so when the sound can't be played, and is at rest again", async () => {
    vi.stubGlobal("fetch", async () => new Response(null, { status: 404 }));
    await press("Play"); expect(state()).toBe("rest"); expect(host.textContent).toContain("The sound did not play.");
  });
});
