// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LiveFilesContext } from "./LiveAsset";
import { LiveFiles } from "./files";
import { LiveThing } from "./LiveThing";
import { createLiveApi } from "./api";
import { FITTED, fitOf, moveTo, zoomTo } from "./largeZoom";
import { parseItems } from "./model";

// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const entry = (id: string, type: string) => ({ id, type, title: `Name of ${id}`, name: `${id}.bin`, mime: "image/png", size: 3, sha256: id, at: 1 });
const item = parseItems([{ id: "one", project: "alpha", kind: "media", state: "done", title: "Looks", entries: [entry("old", "image"), entry("sound", "sound"), entry("film", "film"), entry("new", "image")] }])[0];
const api = createLiveApi("http://hub.test", async () => ({ status: 404, body: "" }));
let root: Root, host: HTMLDivElement, files: LiveFiles;
beforeEach(async () => {
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  files = new LiveFiles(async () => { throw new Error("Unexpected file read"); });
  vi.spyOn(files, "get").mockImplementation(async (_project, _item, wanted) => `blob:${wanted.id}`);
  vi.spyOn(files, "getBlob").mockResolvedValue(new Blob());
  await act(async () => root.render(<LiveFilesContext.Provider value={files}><LiveThing item={item} api={api} project="alpha" library={false} reload={() => {}} widen={() => {}} actions={{ send: async () => {}, draft: async () => {} }} /></LiveFilesContext.Provider>));
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); files.dispose(); vi.restoreAllMocks(); });
const large = () => document.querySelector('[role="dialog"]');
const press = (key: string) => act(async () => { (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const opener = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="Open ${name} large"]`);

it("opens the original picture, walks the versions newest first, and gives focus back", async () => {
  const button = host.querySelector<HTMLButtonElement>(".live-open")!;
  await act(async () => button.click());
  expect(large()!.querySelector("h2")!.textContent).toBe("Name of new");
  expect(large()!.querySelector('[role="status"]')!.textContent).toContain("1 of 3");
  expect(large()!.querySelector("img")!.getAttribute("src")).toBe("blob:new");
  expect(large()!.contains(document.activeElement)).toBe(true);
  await press("ArrowRight"); expect(large()!.querySelector("h2")!.textContent).toBe("Name of film");
  expect(large()!.querySelector("video")!.controls).toBe(true);
  await press("ArrowRight"); expect(large()!.querySelector("h2")!.textContent).toBe("Name of old");
  await press("Escape"); expect(large()).toBeNull();
  expect(document.activeElement).toBe(button);
});
it("offers films large and leaves sounds alone", async () => {
  const show = (version: number) => act(async () => host.querySelector<HTMLButtonElement>(`[aria-label="Show version ${version}"]`)!.click());
  await show(3);
  expect(opener("Name of film")).not.toBeNull();
  await show(2); expect(host.querySelector("audio")).not.toBeNull();
  expect(opener("Name of sound")).toBeNull();
});
it("keeps the spot under the pointer, stops at four times and never loses the picture", () => {
  const phone = { width: 800, height: 1739 }, stage = { width: 1000, height: 700 };
  expect(fitOf(phone, stage)).toBeCloseTo(700 / 1739);
  expect(fitOf({ width: 240, height: 160 }, stage)).toBe(1);
  const real = zoomTo(FITTED, 1, { x: 0, y: 100 }, phone, stage);
  expect(real.scale).toBe(1);
  expect((100 - real.y) / 1).toBeCloseTo(100 / fitOf(phone, stage));
  expect(zoomTo(real, 99, { x: 0, y: 0 }, phone, stage).scale).toBe(4);
  expect(zoomTo(real, .01, { x: 0, y: 0 }, phone, stage)).toEqual(FITTED);
  expect(moveTo(real, { x: 5000, y: 5000 }, phone, stage)).toEqual({ scale: 1, x: 0, y: (1739 - 700) / 2 });
});
