// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveAsset, LiveFilesContext, LivePicture } from "./LiveAsset";
import { LiveChatContext, LiveChatSign } from "./LiveChatSign";
import { LiveFiles } from "./files";
import { PlayBar, usePlayer } from "./LivePlayer";
import { LiveThumb, NearView } from "./LiveThumb";
import { whenInSight } from "./sight";
import { createLiveApi } from "./api";
import { parseItems, type LiveEntry } from "./model";

// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const film: LiveEntry = { id: "film", type: "film", title: "First film", name: "first.mp4", mime: "video/mp4", size: 5 * 1024 * 1024, sha256: "film-sha", poster: null, at: 1 };
const poster: LiveEntry = { ...film, id: "poster", type: "image", name: "poster.png", mime: "image/png", size: 3, sha256: "poster-sha" };
const item = parseItems([{ id: "one", project: "trantor", kind: "media", title: "Two films", entries: [film], state: "running" }])[0];
let root: Root, host: HTMLDivElement, files: LiveFiles;
beforeEach(() => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  files = new LiveFiles(async () => { throw new Error("Unexpected file read"); });
  vi.spyOn(files, "get").mockImplementation(async (_project, _item, entry) => `blob:${entry.id}`);
  vi.spyOn(files, "getBlob").mockResolvedValue(new Blob());
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); files.dispose(); vi.restoreAllMocks(); });
it("requests an early film frame before playback when no poster is supplied", async () => {
  await act(async () => root.render(<LiveFilesContext.Provider value={files}><LiveAsset item={item} entry={film} /></LiveFilesContext.Provider>));
  const video = host.querySelector("video")!;
  expect(video.getAttribute("src")).toBe("blob:film#t=0.1");
  expect(video.controls).toBe(true);
  expect(video.autoplay).toBe(false);
});
it("uses a silent inline film preview wherever a picture is requested", async () => {
  await act(async () => root.render(<LiveFilesContext.Provider value={files}><LivePicture item={item} entry={film} /></LiveFilesContext.Provider>));
  const video = host.querySelector("video");
  expect(video).not.toBeNull();
  expect(video!.getAttribute("src")).toBe("blob:film#t=0.1");
  expect(video!.controls).toBe(false);
  expect(video!.muted).toBe(true);
  expect(video!.hasAttribute("playsinline")).toBe(true);
});
it("keeps explicit posters for pictures and normal film playback", async () => {
  const entry = { ...film, poster: poster.id }, withPoster = { ...item, entries: [entry, poster] };
  await act(async () => root.render(<LiveFilesContext.Provider value={files}><LivePicture item={withPoster} entry={entry} /><LiveAsset item={withPoster} entry={entry} /></LiveFilesContext.Provider>));
  expect(host.querySelector("img")!.getAttribute("src")).toBe("blob:poster");
  expect(host.querySelector("video")!.getAttribute("poster")).toBe("blob:poster");
  expect(host.querySelector("video")!.getAttribute("src")).toBe("blob:film");
});
it("loads a posterless film larger than 4 MiB in the chat card", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chat-film");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const api = createLiveApi("http://hub.test", async () => { throw new Error("Unexpected request"); });
  const read = vi.spyOn(api, "file").mockImplementation(async (_project, _item, _entry, offset, length) => ({ data: btoa("x".repeat(length)), offset, size: film.size, sha256: film.sha256 }));
  await act(async () => root.render(<LiveChatContext.Provider value={{ project: "trantor", item, api, shown: false, visible: true, open: vi.fn(), dismiss: vi.fn() }}><LiveChatSign project="trantor" /></LiveChatContext.Provider>));
  expect(host.querySelector("video")?.getAttribute("src")).toBe("blob:chat-film#t=0.1");
  expect(read).toHaveBeenCalledTimes(3);
  await act(async () => root.render(null));
  expect(revoke).toHaveBeenCalledWith("blob:chat-film");
});
it("gives the player the film's own shape and drops a poster of another shape", async () => {
  const images: { src: string; naturalWidth: number; naturalHeight: number; onload: (() => void) | null }[] = [];
  vi.stubGlobal("Image", class { src = ""; naturalWidth = 1920; naturalHeight = 1080; onload = null; constructor() { images.push(this); } });
  const entry = { ...film, poster: poster.id }, withPoster = { ...item, entries: [entry, poster] };
  await act(async () => root.render(<LiveFilesContext.Provider value={files}><LiveAsset item={withPoster} entry={entry} /></LiveFilesContext.Provider>));
  const video = host.querySelector("video")!;
  const loaded = async (width: number, height: number) => {
    Object.defineProperty(video, "videoWidth", { configurable: true, value: width }); Object.defineProperty(video, "videoHeight", { configurable: true, value: height });
    await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); images[0].onload?.(); });
  };
  await loaded(1280, 720);
  expect(video.getAttribute("poster")).toBe("blob:poster");
  await loaded(1080, 1920);
  expect(video.style.getPropertyValue("--film-shape")).toBe("0.5625");
  expect(video.hasAttribute("poster")).toBe(false);
  expect(video.getAttribute("src")).toBe("blob:film#t=0.1");
  vi.unstubAllGlobals();
});
const cover = (covered: boolean) => act(async () => { vi.spyOn(document, "visibilityState", "get").mockReturnValue(covered ? "hidden" : "visible"); document.dispatchEvent(new Event("visibilitychange")); });
it("a long file stops between two pieces while the window is covered and goes on where it was", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:long");
  const offsets: number[] = [], long = new LiveFiles(async (_project, _item, _entry, offset, length) => { offsets.push(offset); if (!offset) await cover(true); return { data: btoa("x".repeat(length)), offset, size: film.size, sha256: film.sha256 }; }, undefined, whenInSight);
  const url = long.get("trantor", "one", film); await act(async () => { await new Promise(done => setTimeout(done, 100)); });
  expect(offsets).toEqual([0]);
  await cover(false); await expect(url).resolves.toBe("blob:long"); expect(offsets).toEqual([0, 2 * 1024 * 1024, 4 * 1024 * 1024]);
});
it("lets a preview film go while the window is covered and brings it back", async () => {
  vi.stubGlobal("IntersectionObserver", class { constructor(private tell: (seen: { target: Element; isIntersecting: boolean }[]) => void) {} observe(target: Element) { this.tell([{ target, isIntersecting: true }]); } unobserve() {} disconnect() {} });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview"); const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const small = { ...film, size: 4, sha256: "small-sha" }, api = createLiveApi("http://hub.test", async () => ({ status: 200, body: JSON.stringify({ data: btoa("film"), offset: 0, size: 4, sha256: "small-sha" }) }));
  function List() { const node = useRef<HTMLDivElement>(null); return <div ref={node}><NearView root={node}><LiveThumb api={api} project="trantor" id="one" entry={small} /></NearView><LiveFilesContext.Provider value={files}><LivePicture item={item} entry={film} /></LiveFilesContext.Provider></div>; }
  const settle = () => act(async () => { await new Promise(done => setTimeout(done, 20)); });
  await act(async () => root.render(<List />)); await settle(); expect(host.querySelectorAll("video")).toHaveLength(2);
  await cover(true); expect(host.querySelectorAll("video")).toHaveLength(0); expect(revoke).toHaveBeenCalledWith("blob:preview");
  await cover(false); await settle(); expect(host.querySelectorAll("video")).toHaveLength(2);
  vi.unstubAllGlobals();
});
it("covered before a film has started, it stays paused without a complaint", async () => {
  function One() { const node = useRef<HTMLDivElement>(null), player = usePlayer(node); return <><div ref={node} {...player.events}><video /></div><PlayBar player={player} name="one" /></>; }
  await act(async () => root.render(<One />));
  const video = host.querySelector("video")!, play = () => host.querySelector<HTMLButtonElement>(".live-play")!; let stop = () => {};
  // Pausing a film that is still starting ends its play() with an error.
  Object.defineProperties(video, { duration: { value: 9 }, play: { value: () => new Promise((_, fail) => { stop = () => fail(new Error("aborted")); }) }, pause: { value: () => stop() } });
  await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); }); await act(async () => play().click());
  await cover(true); await cover(false);
  expect(play().getAttribute("aria-label")).toBe("Play"); expect(host.querySelector('[role="alert"]')).toBeNull();
});
