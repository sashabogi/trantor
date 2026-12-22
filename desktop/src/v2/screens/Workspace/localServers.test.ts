// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { createPreviewStore, observePreviewOutput, previewNote, serverUrls, type LocalServer } from "./previewStore";

afterEach(() => clearMocks());
const web: LocalServer = { seat: "orchestrator", port: 4088, url: "http://localhost:4088/", tool: "dev server", address: "127.0.0.1", shared: false };
const named = { ...web, url: "http://my-shop.localhost:1355/" };
const scan = (servers: LocalServer[], waiting: number[] = []) => ({ servers, waiting });
const urls = (store: ReturnType<typeof createPreviewStore>) => store.read("p").map(p => p.url);

it("offers a server nobody announced, named for where it runs", () => {
  const store = createPreviewStore();
  store.found("p", scan([web, { ...web, seat: "codex-8", port: 3000, url: "http://localhost:3000/" }]));
  expect(store.read("p")).toMatchObject([{ offered: true, running: true, port: 4088 }, { seat: "codex-8", port: 3000 }]);
  expect(previewNote(store.read("p")[0])).toBe("dev server in main checkout");
});

it("keeps one entry when a process, its proxy name and two terminals tell of the same server", () => {
  const store = createPreviewStore();
  store.found("p", scan([named]));
  store.detect("p", "codex-8", "codex-8", "http://localhost:4088/", "next");
  store.detect("p", "codex-8", "codex-8", "http://127.0.0.1:4088/", "next");
  store.detect("p", "orchestrator", "orchestrator", "http://my-shop.localhost:1355/", "next");
  expect(urls(store)).toEqual([named.url]);

  const announcedFirst = createPreviewStore();
  announcedFirst.detect("p", "codex-8", "codex-8", "http://localhost:4088/pricing", "next");
  announcedFirst.detect("p", "glm-5", "glm-5", "http://127.0.0.1:4088/", "next");
  announcedFirst.opened("p", "codex-8", "http://localhost:4088/pricing");
  announcedFirst.found("p", scan([web]));
  expect(announcedFirst.read("p")).toMatchObject([{ url: "http://localhost:4088/pricing", seat: "orchestrator", port: 4088, offered: false }]);
});

it("does not publish when a scan learns nothing new", () => {
  const store = createPreviewStore();
  store.found("p", scan([web]));
  let published = 0;
  store.subscribe(() => { published++; });
  store.found("p", scan([web]));
  store.found("p", scan([web], [9000]));
  expect(published).toBe(0);
});

it("keeps the entry through a restart on the same port and stops it after two missed scans", () => {
  const store = createPreviewStore();
  store.found("p", scan([web]));
  const before = store.read("p")[0];
  store.found("p", scan([]));
  store.found("p", scan([], [4088]));
  store.found("p", scan([web]));
  expect(store.read("p")[0]).toBe(before);
  store.found("p", scan([]));
  expect(store.read("p")[0].running).toBe(true);
  store.found("p", scan([]));
  expect(store.read("p")[0].running).toBe(false);
  store.found("p", scan([web]));
  expect(store.read("p")).toMatchObject([{ running: true, offered: true, returned: true }]);
});

it("offers two programs on one port, and stops only the one that went", () => {
  const store = createPreviewStore();
  const four = { ...web, url: "http://127.0.0.1:4088/", shared: true };
  const six = { ...web, url: "http://[::1]:4088/", address: "::1", shared: true };
  store.found("p", scan([web]));
  store.found("p", scan([four, six]));
  expect(urls(store)).toEqual([four.url, six.url]);
  expect(store.read("p").map(p => serverUrls(p).every(url => !url.includes("localhost")))).toEqual([true, true]);
  store.found("p", scan([web]));
  store.found("p", scan([web]));
  expect(store.read("p").map(p => p.running)).toEqual([true, false]);
});

it("tells discovery which ports to take at their word", () => {
  const store = createPreviewStore();
  store.detect("p", "codex-8", "codex-8", "http://localhost:8000/docs?key=1", "dev server");
  store.detect("p", "far", "far", "http://localhost:9000/", "dev server", "server");
  store.trust("p", "http://127.0.0.1:3000/");
  store.trust("p", "https://localhost:3443/");
  store.trust("p", "https://example.com/");
  expect(store.trusted("p")).toEqual([8000, 3000]);
  expect(store.trusted("other")).toEqual([]);
});

it("falls back to the plain port when the proxy goes, and checks the server's own port", async () => {
  const store = createPreviewStore();
  store.found("p", scan([named]));
  const asked: string[] = [];
  await store.probe("p", async (host, port) => { asked.push(host + ":" + port); return true; });
  expect(asked).toEqual(["localhost:4088"]);
  store.found("p", scan([web]));
  expect(urls(store)).toEqual([web.url]);
  store.found("p", scan([named]));
  expect(urls(store)).toEqual([web.url]);
});

it("outlives the seat's pane, and turning the search off keeps only announced servers", () => {
  const store = createPreviewStore();
  store.found("p", scan([{ ...web, seat: "codex-8" }, { ...web, seat: "codex-8", port: 3000, url: "http://localhost:3000/" }]));
  store.detect("p", "codex-8", "codex-8", "http://localhost:3000/", "next");
  store.end("p", "codex-8");
  expect(store.read("p").every(p => p.running)).toBe(true);
  store.dropFound("p");
  expect(urls(store)).toEqual(["http://localhost:3000/"]);
});

it("offers an announced API without fetching it, and leaves out Trantor's hub", async () => {
  const store = createPreviewStore();
  const calls: string[] = [];
  mockIPC((command, args) => {
    calls.push(command);
    if (command !== "preview_own_address") return;
    // SAFETY: preview_own_address has one URL argument.
    const { url } = args as { url: string };
    return url.includes(":4477");
  });
  observePreviewOutput("p", "glm-5", undefined, store)(new TextEncoder().encode(
    "Uvicorn running on http://127.0.0.1:8000 (Press CTRL+C to quit)\nhub listening on http://127.0.0.1:4477\n"));
  await new Promise(done => setTimeout(done, 20));
  expect(urls(store)).toEqual(["http://127.0.0.1:8000/"]);
  expect(new Set(calls)).toEqual(new Set(["preview_own_address"]));
});
