// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveAsset, LiveFilesContext, LivePicture } from "./LiveAsset";
import { LiveChatContext, LiveChatSign } from "./LiveChatSign";
import { LiveFiles } from "./files";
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
