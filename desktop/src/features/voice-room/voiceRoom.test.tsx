// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HubClient, type Card, type Peer } from "../../shared/api/client";
import { getCommands } from "../../v2/shell/commands";
import { Rail } from "../../v2/shell/Rail";
import type { Picture } from "./roomRenderer";
import { LONELY_MS, behindSound, createRoomLoop } from "./roomLoop";
import recorded from "./liveAnswers.fixture.json";
import { SILENT_MS } from "./useRoomData";
import { VoiceTrialSetting } from "./VoiceTrialSetting";
import { waiting } from "./VoiceRoom";
import { speedOf } from "./speed";
import { VoiceRoomHost } from "./VoiceRoomHost";
import { BARS, ROW, measureVoice, voiceAt } from "./voiceSound";

const RATE = 24_000;
/** Half a second of nothing, then half a second of one tone. */
const tone = Float32Array.from({ length: RATE }, (_, i) => i < RATE / 2 ? 0 : .5 * Math.sin(2 * Math.PI * 440 * i / RATE));

describe("the sound's measures", () => {
  it("writes the bars where the sound is", () => {
    const { bars, seconds } = measureVoice(tone, RATE);
    expect(seconds).toBe(1);
    expect(Math.max(...bars.slice(0, BARS * .4))).toBeLessThan(.02);
    expect(Math.min(...bars.slice(BARS * .6, BARS * .9))).toBeGreaterThan(.9);
  });
  it("is silent before, in the pause and after", () => {
    const sound = measureVoice(tone, RATE), row = new Float32Array(ROW);
    expect(voiceAt(sound, .75, row)[0]).toBeGreaterThan(.9);
    for (const at of [-.1, .2, 1.1]) expect(voiceAt(sound, at, row)[0]).toBeLessThan(.02);
  });
});

it("reports the median and where the slowest 5% begin", () => {
  const gaps = [...Array<number>(94).fill(16), ...Array<number>(6).fill(50)];
  expect(speedOf(gaps, [1, 2, 3])).toMatchObject({ pictures: 100, median: 16, slow: 50, work: 2 });
  expect(speedOf([], [])).toBeNull();
});
it("reports how far the bars are behind the sound, and says when that can't be known", () => {
  expect(speedOf([16], [1], [...Array<number>(94).fill(18), ...Array<number>(6).fill(-40)])?.behind).toEqual({ median: 18, slow: 40 });
  expect(speedOf([16], [1])?.behind).toBeNull();
});

const storage = () => { const held = new Map<string, string>(); return { getItem: (key: string) => held.get(key) ?? null, setItem: (key: string, value: string) => void held.set(key, value), removeItem: (key: string) => void held.delete(key), clear: () => held.clear(), key: () => null, length: 0 }; };

describe("the loop", () => {
  let drawn: Picture[] = [], hidden = false;
  const renderer = { resize() {}, setBars() {}, setGlass() {}, dispose() {}, draw: (picture: Picture) => { drawn.push({ ...picture, voice: picture.voice.slice() }); } };
  const sound = measureVoice(tone, RATE);
  const run = (ms: number) => { drawn = []; vi.advanceTimersByTime(ms); return drawn.length; };
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
    hidden = false; vi.spyOn(document, "visibilityState", "get").mockImplementation(() => hidden ? "hidden" : "visible");
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
  const speaking = (still = false) => {
    const loop = createRoomLoop(renderer, { still: () => still }), start = performance.now();
    loop.speak({ sound, heard: () => (performance.now() - start) / 1000, stop() {} });
    return loop;
  };
  it("draws at most 12 pictures a second at rest, and every one while speaking", () => {
    const resting = createRoomLoop(renderer, { still: () => false });
    expect(run(2000)).toBeLessThanOrEqual(25); expect(drawn.length).toBeGreaterThan(18); resting.dispose();
    const loop = speaking(); expect(run(900)).toBeGreaterThan(50); loop.dispose();
  });
  it("stands still when nobody has touched anything for 30 seconds, and wakes without a jump", () => {
    const loop = createRoomLoop(renderer, { still: () => false });
    run(LONELY_MS + 6000); const before = drawn[drawn.length - 1].time;
    expect(run(20_000)).toBe(0);
    for (const name of ["pointermove", "keydown"]) {
      window.dispatchEvent(new Event(name)); expect(run(3000)).toBeGreaterThan(20);
      const steps = drawn.map((picture, i) => picture.time - (drawn[i - 1]?.time ?? picture.time));
      expect(Math.max(...steps)).toBeLessThan(.04); expect(drawn[0].time).toBeGreaterThanOrEqual(before); expect(drawn[0].time - before).toBeLessThan(name === "pointermove" ? .02 : 20);
      run(LONELY_MS + 6000); expect(run(5000)).toBe(0);
    }
    window.dispatchEvent(new Event("wheel")); run(2000); loop.dispose(); window.dispatchEvent(new Event("pointermove")); expect(run(1000)).toBe(0);
  });
  it("is woken by a sentence", () => {
    const loop = createRoomLoop(renderer, { still: () => false }); run(LONELY_MS + 6000); expect(run(5000)).toBe(0);
    const start = performance.now(); loop.speak({ sound, heard: () => (performance.now() - start) / 1000, stop() {} });
    expect(run(900)).toBeGreaterThan(50); loop.dispose();
  });
  it("writes the ring from what was heard", () => {
    const loop = speaking(); run(750); loop.dispose();
    const last = drawn[drawn.length - 1];
    expect(last.written).toBeGreaterThan(.7); expect(last.written).toBeLessThan(.77); expect(last.voice[0]).toBeGreaterThan(.9);
  });
  it("asks the sound card how far the drawn bar is behind it", () => {
    // The newest bar that can be seen stands 1.25 bars behind the pen.
    const pen = 1.25 / BARS, playing = (now: number | null) => ({ sound, heard: () => 0, sounding: () => now, stop() {} });
    expect(behindSound(playing(.5 + .018), .5 + pen, 0)).toBeCloseTo(18, 3);
    expect(behindSound(playing(3.51), .5 + pen, 0)).toBeCloseTo(10, 3);
    expect(behindSound(playing(null), .5, 0)).toBeNull(); expect(behindSound(playing(.5), 0, 0)).toBeNull();
  });
  it("reports the delay of every picture while it speaks, and none at rest", () => {
    const delays: (number | null)[] = [], loop = createRoomLoop(renderer, { still: () => false, onPicture: (_gap, _work, behind) => delays.push(behind) });
    run(500); expect(delays.every(delay => delay === null)).toBe(true); delays.length = 0;
    const start = performance.now(), heard = () => (performance.now() - start) / 1000;
    loop.speak({ sound, heard, sounding: at => (at - start) / 1000, stop() {} }); run(700); loop.dispose();
    const known = delays.filter(delay => delay !== null); expect(known.length).toBeGreaterThan(30);
    // One picture and the pen: the sound and the bar are well under 50 ms apart.
    expect(Math.max(...known.map(Math.abs))).toBeLessThan(35);
  });
  it("draws nothing once stopped, and keeps what was written", () => {
    const loop = speaking(); run(600); loop.stop(); run(4000);
    const last = drawn[drawn.length - 1]; expect(last.keep).toBe(1); expect(last.written).toBeGreaterThan(.5);
    expect(run(2000)).toBe(0); loop.dispose();
  });
  it("draws nothing while the window is hidden, and goes on after", () => {
    const loop = speaking(); hidden = true; document.dispatchEvent(new Event("visibilitychange")); expect(run(1000)).toBe(0);
    hidden = false; document.dispatchEvent(new Event("visibilitychange")); expect(run(500)).toBeGreaterThan(20); loop.dispose();
  });
  it("keeps the ball still with reduced motion while the ring writes", () => {
    const loop = speaking(true); run(700); loop.dispose();
    expect(new Set(drawn.map(picture => picture.time)).size).toBe(1);
    expect(drawn.every(picture => picture.voice.every(value => value === 0))).toBe(true);
    expect(drawn[drawn.length - 1].written).toBeGreaterThan(.6);
  });
});

const minute = 60_000;
/** A hub with what is given, and nothing else. */
const hubWith = (peers: Peer[], cards: Card[]): HubClient => Object.assign(new HubClient("http://hub.test"), {
  peers: async () => peers, tasks: async () => cards, card: async (id: number) => ({ task: cards.find(card => card.id === id) ?? null, events: [], messages: [] }),
  balances: async () => ({ ts: 0, entries: [] }), machinesHealth: async () => ({ staleAfterMs: minute, machines: [] }), streamEvents: () => () => {},
});

it("says that nothing waits only when that is known", () => {
  expect([0, 1, 2].map(count => waiting(count, false))).toEqual(["Nothing waits for you", "One thing waits for you", "2 things wait for you"]);
  expect([waiting(null, false), waiting(0, true)]).toEqual(["What waits for you isn't known now", "What waits for you isn't known now"]);
});

describe("the layers around the ball", () => {
  it("have no filter, which would be worked out again for every picture of the ball", () => {
    const styles = readFileSync("src/features/voice-room/voice-room.css", "utf8").replace(/\/\*[^]*?\*\//g, "");
    expect(styles).toContain(".voice-ball,.voice-names,.voice-words{will-change:transform}");
    expect(styles).not.toMatch(/filter\s*:/);
  });
});

describe("the trial", () => {
  let host: HTMLElement, root: Root;
  const onOpen = vi.fn();
  const rows = () => getCommands().filter(command => command.id.startsWith("voice.")).map(command => command.id);
  const start = async (answer: () => string, client = hubWith([], []), live = new Map<string, unknown>()) => {
    vi.stubGlobal("localStorage", storage()); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // SAFETY: hub_request always names its path; every other command is answered without it.
    mockIPC((command, args) => command === "config_command" ? answer() : command === "hub_request" ? { status: 200, body: JSON.stringify(live.get(String((args as { path?: string }).path)) ?? { items: [] }) } : null);
    host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
    await act(async () => { root.render(<VoiceRoomHost client={client} states={{}} needsYou={0} onOpen={onOpen} />); });
  };
  afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); vi.restoreAllMocks(); onOpen.mockReset(); });
  const open = async () => {
    await act(async () => { getCommands().find(command => command.id === "voice.room")?.run(); await import("./VoiceRoom"); });
    await vi.waitFor(() => expect(host.querySelector("dialog")).not.toBeNull());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
  };
  it("is not in the search while off, or with a CLI that doesn't know it", async () => {
    await start(() => JSON.stringify({ key: "voice.trial", value: false })); expect(rows()).toEqual([]);
    await act(async () => root.unmount()); host.remove();
    await start(() => { throw new Error("unknown config key voice.trial"); }); expect(rows()).toEqual([]);
  });
  it("is in the search when on, opens, and Escape closes it", async () => {
    await start(() => JSON.stringify({ key: "voice.trial", value: true })); expect(rows()).toEqual(["voice.room", "voice.room.speed"]);
    await open();
    expect([...host.querySelectorAll("button")].map(button => button.textContent)).toEqual(["Play", "Stop", "Close"]);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(host.querySelector("dialog")).toBeNull();
  });
  it("says so when there is nothing", async () => {
    await start(() => JSON.stringify({ key: "voice.trial", value: true })); await open();
    for (const text of ["No project is working now.", "Nothing in Live yet.", "No plan says how much is used.", "Nothing waits for you"]) expect(host.textContent).toContain(text);
    expect(host.textContent).not.toMatch(/\d+ (min|h|days)|\d%/);
  });
  it("shows a project at work, and since when from the card's history", async () => {
    const now = Date.now(), card: Card = { id: 7, project: "harbor", title: "Builds the ferry page", status: "doing", workedBy: "claude-3:harbor", history: [{ from: "todo", to: "doing", ts: now - 41.5 * minute }] };
    await start(() => JSON.stringify({ key: "voice.trial", value: true }), hubWith([{ session: "claude-3:harbor", project: "harbor", status: "working", online: true, lastSeen: now }], [card])); await open();
    await vi.waitFor(() => expect(host.querySelector(".voice-projects")?.textContent).toContain("41 min"));
    expect(host.querySelector(".voice-projects")?.textContent).toContain("Builds the ferry page"); expect(host.querySelector(".voice-names")?.getAttribute("aria-label")).toBe("On the ring"); expect(host.querySelector(".voice-names [role=button]")?.getAttribute("aria-label")).toBe("harbor, 41 min, open its Workspace");
  });
  const ON = () => JSON.stringify({ key: "voice.trial", value: true });
  const working = (project: string): Peer => ({ session: `claude-3:${project}`, project, status: "working", online: true, lastSeen: Date.now() });
  const button = (label: string) => [...host.querySelectorAll<HTMLElement>("button,[role=button]")].find(one => one.getAttribute("aria-label") === label);
  it("opens a thing in Live and a project in its Workspace, by click and by key, and closes itself", async () => {
    const live = new Map<string, unknown>(Object.entries(recorded.answers));
    await start(ON, hubWith([working("harbor")], []), live);
    for (const [label, press, asked] of [
      ["A walk in the evening, open in Live", (one: HTMLElement) => one.click(), ["harbor", "walk"]],
      ["Out at sea, open in Live", (one: HTMLElement) => one.click(), ["quarry", "waiting"]],
      ["harbor, open its Workspace", (one: HTMLElement) => one.click(), ["harbor"]],
    ] as const) {
      await open(); await vi.waitFor(() => expect(button(label)).toBeDefined());
      await act(async () => { press(button(label)!); });
      expect(onOpen.mock.lastCall?.filter(Boolean)).toEqual(asked); expect(host.querySelector("dialog")).toBeNull();
    }
    // A name on the ring isn't a button of the page, so its keys are its own.
    await open(); await vi.waitFor(() => expect(host.querySelector(".voice-names [role=button]")).not.toBeNull());
    await act(async () => { host.querySelector(".voice-names [role=button]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onOpen).toHaveBeenCalledTimes(4); expect(host.querySelector("dialog")).toBeNull();
    expect(host.querySelectorAll(".voice-open")).toHaveLength(0);
  });
  it("shows fewer things in a small window", async () => {
    const small = vi.spyOn(window, "matchMedia"), real = window.matchMedia.bind(window);
    // SAFETY: the page only reads matches and listens for changes.
    small.mockImplementation(query => Object.assign(Object.create(EventTarget.prototype), { matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {} }) as ReturnType<typeof real>);
    await start(ON, hubWith(["harbor", "quarry", "lantern"].map(working), []), new Map<string, unknown>(Object.entries(recorded.answers))); await open();
    await vi.waitFor(() => expect(host.querySelectorAll(".voice-right li")).toHaveLength(2));
    expect(host.querySelectorAll(".voice-project")).toHaveLength(2); expect(host.querySelector(".voice-more")?.textContent).toBe("and 1 more on the ring");
  });
  it("says after 45 seconds that the hub is gone and from when the numbers are, and takes it back", async () => {
    const client = hubWith([working("harbor")], []), peers = client.peers.bind(client); let gone = false;
    client.peers = () => gone ? new Promise<Peer[]>(() => {}) : peers();
    await start(ON, client); vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    // Ten seconds into a minute, so that the minute doesn't turn between the answer and the look at the clock.
    vi.setSystemTime(Math.floor(Date.now() / minute) * minute + 10_000);
    try {
      const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      const since = () => host.querySelector(".voice-since")?.textContent;
      await act(async () => { getCommands().find(command => command.id === "voice.room")?.run(); await import("./VoiceRoom"); }); await pass(1000);
      expect(host.textContent).toContain("Nothing waits for you"); expect(since()).toBe("");
      const at = new Date().toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
      gone = true; await pass(SILENT_MS - 5000); expect(since()).toBe("");
      await pass(16 * minute); expect(since()).toBe(`The hub isn't answering. All this is from ${at}.`);
      // What was at work then is still said, not "nobody works".
      expect(host.textContent).toContain("What waits for you isn't known now"); expect(host.querySelectorAll(".voice-project")).toHaveLength(1);
      gone = false; await pass(11_000); expect(since()).toBe(""); expect(host.textContent).toContain("Nothing waits for you");
    } finally { vi.useRealTimers(); }
  });
  it("is switched in Settings, and the search has it at once", async () => {
    let value = false;
    const entry = () => JSON.stringify({ key: "voice.trial", type: "boolean", default: false, doc: "", configured: value, value });
    vi.stubGlobal("localStorage", storage()); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    mockIPC((command, args) => {
      if (command !== "config_command") return null;
      // SAFETY: config_command is always called with its list of words.
      const asked = (args as { args: string[] }).args;
      if (asked.includes("set")) value = asked[asked.length - 1] === "true";
      return entry();
    });
    host = document.body.appendChild(document.createElement("div")); root = createRoot(host);
    await act(async () => { root.render(<><VoiceTrialSetting /><Rail screen="dashboard" project="shop" live={[]} needsYou={0} update={null} onNavigate={() => {}} /><VoiceRoomHost client={hubWith([], [])} states={{}} needsYou={0} onOpen={onOpen} /></>); });
    expect(host.textContent).toContain("The room (trial)"); expect(rows()).toEqual([]);
    const press = () => act(async () => { host.querySelector<HTMLElement>("[role=switch]")!.click(); });
    const door = (name: string) => [...host.querySelectorAll("button")].find(button => (button.getAttribute("aria-label") ?? button.textContent) === name);
    expect(door("Open the room")).toBeUndefined(); expect(door("The room")).toBeUndefined();
    await press(); await vi.waitFor(() => expect(rows()).toEqual(["voice.room", "voice.room.speed"]));
    await act(async () => { await import("./VoiceRoom"); });
    for (const name of ["Open the room", "The room"]) {
      await act(async () => { door(name)?.click(); });
      await vi.waitFor(() => expect(host.querySelector("dialog")).not.toBeNull());
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
      expect(host.querySelector("dialog")).toBeNull();
    }
    // The same kind of button as its neighbours, with the still ball in it.
    expect(door("The room")?.className).toBe(door("Inbox")?.className); expect(door("The room")?.querySelector("svg animate, canvas")).toBeNull();
    await act(async () => { door("The room")?.click(); }); await vi.waitFor(() => expect(host.querySelector("dialog")).not.toBeNull());
    await press(); await vi.waitFor(() => expect(rows()).toEqual([]));
    expect(door("Open the room")).toBeUndefined(); expect(door("The room")).toBeUndefined();
    await press(); await vi.waitFor(() => expect(door("The room")).toBeDefined()); expect(host.querySelector("dialog")).toBeNull();
  });
});
