// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLiveApi, type FilePiece } from "./api";
import { LiveFiles } from "./files";
import { filmUrl } from "./filmThumbs";
import { LiveAsset, LiveFilesContext } from "./LiveAsset";
import { LiveThing } from "./LiveThing";
import { parseItems, type LiveEntry } from "./model";

// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MB = 1024 * 1024;
const PIECE = 2 * MB;

function writeBox(buf: Uint8Array, offset: number, type: string, size: number) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  view.setUint32(offset, size, false);
  for (let i = 0; i < 4; i++) buf[offset + 4 + i] = type.charCodeAt(i);
}

/** Builds a minimal MP4 byte buffer with `moov` either before `mdat` (faststart) or at the end. */
function makeMp4(totalSize: number, faststart: boolean) {
  const buf = new Uint8Array(totalSize);
  writeBox(buf, 0, "ftyp", 24);
  for (let i = 0; i < 4; i++) buf[8 + i] = "isom".charCodeAt(i);
  if (faststart) {
    writeBox(buf, 24, "moov", 1024);
    writeBox(buf, 24 + 1024, "mdat", totalSize - 24 - 1024);
  } else {
    writeBox(buf, 24, "mdat", totalSize - 24 - 1024);
    writeBox(buf, totalSize - 1024, "moov", 1024);
  }
  return buf;
}

function encodeSlice(bytes: Uint8Array, offset: number, length: number) {
  let binary = "";
  const slice = bytes.subarray(offset, offset + length);
  for (let i = 0; i < slice.length; i += 16384) binary += String.fromCharCode(...slice.subarray(i, i + 16384));
  return btoa(binary);
}

const makeFilmEntry = (size: number, id = "big-film"): LiveEntry => ({
  id, type: "film", title: "Big film", name: "big.mp4", mime: "video/mp4", size, sha256: `${id}-sha`, poster: null, at: 1,
});
const makeFilmItem = (entry: LiveEntry) => parseItems([{
  id: "one", project: "trantor", kind: "media", title: "Render", state: "done", entries: [entry],
}])[0];
const dummyApi = createLiveApi("http://hub.test", async () => ({ status: 404, body: "" }));

let root: Root, host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("shows loading and percent at once instead of a grey play button, and reports index at the end until complete", async () => {
  const bytes = makeMp4(10 * MB, false);
  const entry = makeFilmEntry(bytes.length, "late-index");
  const item = makeFilmItem(entry);
  const pending = new Map<number, (piece: FilePiece) => void>();
  const files = new LiveFiles((_p, _i, _e, offset, length) => new Promise<FilePiece>(resolve => {
    pending.set(offset, resolve);
    void length;
  }));
  let urlCount = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:late-${++urlCount}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const deliver = async (offset: number) => {
    const length = Math.min(PIECE, bytes.length - offset);
    const resolve = pending.get(offset);
    expect(resolve, `piece at ${offset}`).toBeDefined();
    pending.delete(offset);
    await act(async () => {
      resolve!({ data: encodeSlice(bytes, offset, length), offset, size: bytes.length, sha256: entry.sha256 });
      await Promise.resolve();
    });
  };
  try {
    await act(async () => root.render(
      <LiveFilesContext.Provider value={files}>
        <LiveThing item={item} api={dummyApi} project="trantor" library={false} reload={() => {}} widen={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />
      </LiveFilesContext.Provider>
    ));
    // At 0%: no grey disabled play button; shows loading and 0% immediately.
    expect(host.querySelector(".live-play")).toBeNull();
    expect(host.textContent).toContain("0%");
    expect(host.textContent).toMatch(/Loading/i);

    await deliver(0);
    // Piece 0 arrived (20%), mdat before moov: still no video, says index is at the end.
    expect(host.querySelector("video")).toBeNull();
    expect(host.textContent).toContain("20%");
    expect(host.textContent).toMatch(/index.*end|once loaded|when loaded/i);

    for (const offset of [2 * MB, 4 * MB, 6 * MB, 8 * MB]) await deliver(offset);
    expect(host.querySelector("video")?.getAttribute("src")).toBe("blob:late-1#t=0.1");
    expect(host.querySelector(".live-play")).not.toBeNull();
  } finally { files.dispose(); }
});

it("reads up to 4 pieces at the same time in order of need", async () => {
  const bytes = makeMp4(14 * MB, false);
  const entry = makeFilmEntry(bytes.length, "parallel-film");
  const requested: number[] = [];
  const resolvers = new Map<number, () => void>();
  let inFlight = 0, maxInFlight = 0;
  const files = new LiveFiles((_p, _i, _e, offset, length) => {
    requested.push(offset);
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    return new Promise<FilePiece>(resolve => {
      resolvers.set(offset, () => {
        inFlight--;
        resolve({ data: encodeSlice(bytes, offset, length), offset, size: bytes.length, sha256: entry.sha256 });
      });
    });
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:parallel");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    const done = files.get("trantor", "one", entry);
    await Promise.resolve();
    expect(requested).toEqual([0]);
    resolvers.get(0)!();
    await new Promise(r => setTimeout(r, 10));
    // Pieces 1..4 are read concurrently (4 at once), in ascending offset order.
    expect(requested).toEqual([0, 2 * MB, 4 * MB, 6 * MB, 8 * MB]);
    expect(maxInFlight).toBe(4);
    for (const off of [2 * MB, 4 * MB, 6 * MB, 8 * MB]) resolvers.get(off)!();
    await new Promise(r => setTimeout(r, 10));
    expect(requested).toEqual([0, 2 * MB, 4 * MB, 6 * MB, 8 * MB, 10 * MB, 12 * MB]);
    for (const off of [10 * MB, 12 * MB]) resolvers.get(off)!();
    await expect(done).resolves.toBe("blob:parallel");
    expect(maxInFlight).toBe(4);
  } finally { files.dispose(); }
});

it("starts playing a faststart MP4 (moov before mdat) before all pieces arrive and upgrades seamlessly", async () => {
  const bytes = makeMp4(10 * MB, true);
  const entry = makeFilmEntry(bytes.length, "faststart-film");
  const item = makeFilmItem(entry);
  const pending = new Map<number, (piece: FilePiece) => void>();
  const files = new LiveFiles((_p, _i, _e, offset) => new Promise<FilePiece>(resolve => { pending.set(offset, resolve); }));
  let urlCount = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:fast-${++urlCount}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const deliver = async (offset: number) => {
    const length = Math.min(PIECE, bytes.length - offset);
    const resolve = pending.get(offset)!;
    pending.delete(offset);
    await act(async () => {
      resolve({ data: encodeSlice(bytes, offset, length), offset, size: bytes.length, sha256: entry.sha256 });
      await Promise.resolve();
    });
  };
  try {
    await act(async () => root.render(
      <LiveFilesContext.Provider value={files}>
        <LiveThing item={item} api={dummyApi} project="trantor" library={false} reload={() => {}} widen={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />
      </LiveFilesContext.Provider>
    ));
    await deliver(0);
    // After only 1 of 5 pieces (20%), the video is already playable!
    const video = host.querySelector("video")!;
    expect(video).not.toBeNull();
    expect(video.getAttribute("src")).toBe("blob:fast-1#t=0.1");
    expect(host.textContent).toContain("20%");

    // Simulate playing at 2.5s when the remaining pieces arrive.
    const playSpy = vi.fn(async () => {});
    Object.defineProperties(video, { duration: { configurable: true, value: 30 }, play: { configurable: true, value: playSpy } });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("play"));
      video.currentTime = 2.5;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(host.querySelector<HTMLButtonElement>(".live-play")!.disabled).toBe(false);

    for (const offset of [2 * MB, 4 * MB, 6 * MB, 8 * MB]) await deliver(offset);
    // Same <video> node upgraded to complete blob URL and restores time + playback on loadedmetadata.
    expect(host.querySelector("video")).toBe(video);
    expect(video.getAttribute("src")).toBe("blob:fast-2");
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
    expect(video.currentTime).toBe(2.5);
    expect(playSpy).toHaveBeenCalled();
  } finally { files.dispose(); }
});

it("filmUrl thumbnail resolves on the early faststart prefix without waiting for every piece", async () => {
  const bytes = makeMp4(10 * MB, true);
  const entry = makeFilmEntry(bytes.length, "thumb-fast");
  const pending = new Map<number, (piece: FilePiece) => void>();
  const api = createLiveApi("http://hub.test", async () => ({ status: 404, body: "" }));
  vi.spyOn(api, "file").mockImplementation((_p, _i, _e, offset) => new Promise<FilePiece>(resolve => { pending.set(offset, resolve); }));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thumb-early");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const thumb = filmUrl(api, "trantor", "one", entry, () => true);
  try {
    await new Promise(r => setTimeout(r, 10));
    pending.get(0)!({ data: encodeSlice(bytes, 0, PIECE), offset: 0, size: bytes.length, sha256: entry.sha256 });
    await expect(thumb.url).resolves.toBe("blob:thumb-early");
    expect([...pending.keys()]).toEqual([0]);
  } finally { thumb.dispose(); }
});

it("shows a plain failure message with Try again, and recovers when clicked", async () => {
  const bytes = makeMp4(4096, true);
  const entry = makeFilmEntry(bytes.length, "retry-film");
  const item = makeFilmItem(entry);
  let fail = true;
  const files = new LiveFiles(async (_p, _i, _e, offset, length) => {
    if (fail) throw new Error("Live could not reach the hub.");
    return { data: encodeSlice(bytes, offset, length), offset, size: bytes.length, sha256: entry.sha256 };
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:recovered");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    await act(async () => root.render(
      <LiveFilesContext.Provider value={files}>
        <LiveThing item={item} api={dummyApi} project="trantor" library={false} reload={() => {}} widen={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />
      </LiveFilesContext.Provider>
    ));
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toContain("Live could not reach the hub.");
    expect(host.querySelector(".live-play")).toBeNull();
    const retry = [...host.querySelectorAll("button")].find(b => b.textContent?.trim() === "Try again");
    expect(retry).toBeDefined();
    fail = false;
    await act(async () => { retry!.click(); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector("video")?.getAttribute("src")).toBe("blob:recovered#t=0.1");
  } finally { files.dispose(); }
});

it("fails if no piece arrives for 30 seconds and resets the timer when pieces arrive", async () => {
  vi.useFakeTimers();
  const bytes = makeMp4(4 * MB, false);
  const entry = makeFilmEntry(bytes.length, "stall-film");
  const item = makeFilmItem(entry);
  const pending = new Map<number, (piece: FilePiece) => void>();
  const files = new LiveFiles((_p, _i, _e, offset) => new Promise<FilePiece>(resolve => { pending.set(offset, resolve); }));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stalled");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    await act(async () => root.render(
      <LiveFilesContext.Provider value={files}>
        <LiveAsset item={item} entry={entry} />
      </LiveFilesContext.Provider>
    ));
    await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    // Piece 0 arrives at 25s -> resets the 30s stall timer.
    await act(async () => {
      pending.get(0)!({ data: encodeSlice(bytes, 0, PIECE), offset: 0, size: bytes.length, sha256: entry.sha256 });
      await Promise.resolve();
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    // 30s after piece 0 with no piece 1 -> fails plainly with Try again.
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toMatch(/30 seconds/i);
    expect([...host.querySelectorAll("button")].some(b => b.textContent?.trim() === "Try again")).toBe(true);
  } finally { files.dispose(); }
});

it("keeps the same video src across re-renders after timeupdate", async () => {
  const bytes = makeMp4(4096, true);
  const entry = makeFilmEntry(bytes.length, "stable-src");
  const item = makeFilmItem(entry);
  const files = new LiveFiles(async (_p, _i, _e, offset, length) => ({
    data: encodeSlice(bytes, offset, length), offset, size: bytes.length, sha256: entry.sha256,
  }));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:stable-1");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    await act(async () => root.render(
      <LiveFilesContext.Provider value={files}>
        <LiveThing item={item} api={dummyApi} project="trantor" library={false} reload={() => {}} widen={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />
      </LiveFilesContext.Provider>
    ));
    const video = host.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("blob:stable-1#t=0.1");
    Object.defineProperty(video, "duration", { configurable: true, value: 20 });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.currentTime = 1.2;
      video.dispatchEvent(new Event("timeupdate"));
    });
    // LiveThing re-rendered on timeupdate; the video src for the same blob url must not change.
    expect(video.getAttribute("src")).toBe("blob:stable-1#t=0.1");
  } finally { files.dispose(); }
});

it("an exchange during play keeps the time, continues playing, and shows no error", async () => {
  const bytes = makeMp4(10 * MB, true);
  const entry = makeFilmEntry(bytes.length, "exchange-play");
  const item = makeFilmItem(entry);
  const pending = new Map<number, (piece: FilePiece) => void>();
  const files = new LiveFiles((_p, _i, _e, offset) => new Promise<FilePiece>(resolve => { pending.set(offset, resolve); }));
  let urlCount = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:ex-${++urlCount}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const deliver = async (offset: number) => {
    const length = Math.min(PIECE, bytes.length - offset);
    const resolve = pending.get(offset)!;
    pending.delete(offset);
    await act(async () => {
      resolve({ data: encodeSlice(bytes, offset, length), offset, size: bytes.length, sha256: entry.sha256 });
      await Promise.resolve();
    });
  };
  try {
    await act(async () => root.render(
      <LiveFilesContext.Provider value={files}>
        <LiveThing item={item} api={dummyApi} project="trantor" library={false} reload={() => {}} widen={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />
      </LiveFilesContext.Provider>
    ));
    await deliver(0);
    const video = host.querySelector("video")!;
    let abortFirstPlay: ((err: Error) => void) | null = null;
    let playCalls = 0;
    const playSpy = vi.fn(() => {
      playCalls++;
      if (playCalls === 1) {
        return new Promise<void>((_resolve, reject) => { abortFirstPlay = reject; });
      }
      return Promise.resolve();
    });
    Object.defineProperties(video, {
      duration: { configurable: true, value: 30 },
      play: { configurable: true, value: playSpy },
      pause: { configurable: true, value: vi.fn() },
    });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.currentTime = 2.4;
      video.dispatchEvent(new Event("timeupdate"));
    });

    // User presses Play; play() is pending when the source upgrades from early prefix to full file.
    const playBtn = () => host.querySelector<HTMLButtonElement>(".live-play")!;
    const slider = () => host.querySelector<HTMLInputElement>('input[type="range"]')!;
    await act(async () => { playBtn().click(); });
    for (const offset of [2 * MB, 4 * MB, 6 * MB, 8 * MB]) await deliver(offset);
    expect(video.getAttribute("src")).toBe("blob:ex-2");

    // Simulate WebKit aborting the pending play() and resetting currentTime to 0 before loadedmetadata.
    await act(async () => {
      video.currentTime = 0;
      video.dispatchEvent(new Event("durationchange"));
      video.dispatchEvent(new Event("timeupdate"));
      video.dispatchEvent(new Event("pause"));
      abortFirstPlay?.(new DOMException("The play() request was interrupted by a new load request.", "AbortError"));
      await Promise.resolve();
    });

    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(playBtn().getAttribute("aria-label")).toBe("Pause");
    expect(Number(slider().value)).toBeCloseTo(2.4, 1);

    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      await Promise.resolve();
    });
    expect(video.currentTime).toBeCloseTo(2.4, 1);
    expect(playCalls).toBe(2);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(playBtn().getAttribute("aria-label")).toBe("Pause");
  } finally { files.dispose(); }
});

it("a real play() failure without a source exchange still shows the error", async () => {
  const bytes = makeMp4(4096, true);
  const entry = makeFilmEntry(bytes.length, "real-play-fail");
  const item = makeFilmItem(entry);
  const files = new LiveFiles(async (_p, _i, _e, offset, length) => ({
    data: encodeSlice(bytes, offset, length), offset, size: bytes.length, sha256: entry.sha256,
  }));
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fail-1");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    await act(async () => root.render(
      <LiveFilesContext.Provider value={files}>
        <LiveThing item={item} api={dummyApi} project="trantor" library={false} reload={() => {}} widen={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />
      </LiveFilesContext.Provider>
    ));
    const video = host.querySelector("video")!;
    Object.defineProperties(video, {
      duration: { configurable: true, value: 12 },
      play: { configurable: true, value: vi.fn(() => Promise.reject(new DOMException("Not allowed", "NotAllowedError"))) },
      pause: { configurable: true, value: vi.fn() },
    });
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
    const playBtn = host.querySelector<HTMLButtonElement>(".live-play")!;
    await act(async () => { playBtn.click(); await Promise.resolve(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("It could not play. Press play again.");
    expect(playBtn.getAttribute("aria-label")).toBe("Play");
  } finally { files.dispose(); }
});

it("does not swap src on initial waiting before playing, and refreshes smoothly as playback approaches loaded bytes", async () => {
  const bytes = makeMp4(10 * MB, true);
  const entry = makeFilmEntry(bytes.length, "no-thrash");
  const item = makeFilmItem(entry);
  const pending = new Map<number, (piece: FilePiece) => void>();
  const files = new LiveFiles((_p, _i, _e, offset) => new Promise<FilePiece>(resolve => { pending.set(offset, resolve); }));
  let urlCount = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:nt-${++urlCount}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const deliver = async (offset: number) => {
    const length = Math.min(PIECE, bytes.length - offset);
    const resolve = pending.get(offset)!;
    pending.delete(offset);
    await act(async () => {
      resolve({ data: encodeSlice(bytes, offset, length), offset, size: bytes.length, sha256: entry.sha256 });
      await Promise.resolve();
    });
  };
  try {
    await act(async () => root.render(
      <LiveFilesContext.Provider value={files}>
        <LiveThing item={item} api={dummyApi} project="trantor" library={false} reload={() => {}} widen={() => {}} actions={{ send: async () => {}, draft: async () => {} }} />
      </LiveFilesContext.Provider>
    ));
    await deliver(0);
    await deliver(2 * MB); // 4 MB available, video currently on 2 MB prefix (blob:nt-1)
    const video = host.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("blob:nt-1#t=0.1");
    Object.defineProperties(video, {
      duration: { configurable: true, value: 10 },
      play: { configurable: true, value: vi.fn(async () => {}) },
      pause: { configurable: true, value: vi.fn() },
    });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("play"));
      // WebKit fires waiting immediately on play() before frame 0 decodes.
      video.dispatchEvent(new Event("waiting"));
    });
    // Must not swap src during initial startup waiting.
    expect(video.getAttribute("src")).toBe("blob:nt-1#t=0.1");

    // Once playing approaches the end of the 2 MB prefix (~2s of a 10s film), it refreshes to 4 MB.
    await act(async () => {
      video.dispatchEvent(new Event("playing"));
      video.currentTime = 1.6;
      video.dispatchEvent(new Event("timeupdate"));
    });
    expect(video.getAttribute("src")).toBe("blob:nt-2");
  } finally { files.dispose(); }
});
