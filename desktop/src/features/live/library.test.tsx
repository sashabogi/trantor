// @vitest-environment happy-dom
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLiveApi } from "./api";
import { LiveFiles } from "./files";
import { mergeFirst, canonicalGroup, parseLibrary } from "./library";
import { LivePanel } from "./LivePanel";
import { LiveThing } from "./LiveThing";
import { PlayBar, usePlayer } from "./LivePlayer";
import { dayTime, displayEntries, parseItems, versionsOf, type LiveEntry, type LiveItem, type LiveMark } from "./model";
import type { SideArea } from "./sideArea";

const NOW = new Date(2026, 11, 30, 17, 5).getTime(), at = (h: number, m: number, back = 0) => new Date(2026, 11, 30 - back, h, m).getTime();
type Wire = { id: string; group: string | null; mark: LiveMark | null; versions: number; parts?: number; partTypes?: LiveEntry["type"][]; updatedAt: number; state?: string; inApp?: { build: string; since: number; version: number } | null; title?: string; rev?: number; current?: string | null };
let rows: Wire[], asked: string[], posts: string[], refuse: Set<string>, per: number, sent: string[], silent: Set<string>;
let host: HTMLDivElement, root: Root, near: ((seen: { target: Element; isIntersecting: boolean }[]) => void)[], watched: Set<Element>;
const entry = (row: Wire, n: number, format: string | null) => ({ id: `${row.id}-${n}${format ?? ""}`, type: "image", title: `File ${n}`, name: "a.png", mime: "image/png", size: 3, sha256: `${row.id}${n}`, at: n, madeAt: at(10, n), changed: format === "wide" ? "" : `Change ${n}`, format, role: "version", version: n });
const part = (row: Wire, n: number, type: LiveEntry["type"] = "image") => ({ id: `${row.id}-part-${n}`, type, title: `Part ${n}`, name: type === "image" ? `part-${n}.png` : `part-${n}.glb`, mime: type === "image" ? "image/png" : "model/gltf-binary", size: 3, sha256: `${row.id}p${n}`, at: n, madeAt: at(10, n), changed: "", format: null, role: "part", version: null, poster: null });
const versions = (row: Wire) => Array.from({ length: row.versions }, (_, i) => ({ version: i + 1, madeAt: at(10, i + 1), changed: `Change ${i + 1}`, entries: ["tall", "wide"].map(f => entry(row, i + 1, f)) }));
const partsOf = (row: Wire) => Array.from({ length: row.parts ?? 0 }, (_, i) => part(row, i + 1, row.partTypes?.[i] ?? "image"));
const full = (row: Wire) => ({ id: row.id, project: "alpha", title: row.title ?? row.id, by: "claude-2:alpha", kind: "media", state: row.state ?? "done", rev: row.rev ?? 1, updatedAt: row.updatedAt, seen: true, mark: row.mark, markAt: at(16, 0), current: row.current ?? null, ...!silent.has(row.id) && { inApp: row.inApp ?? null }, versions: versions(row), parts: partsOf(row), entries: [...versions(row).flatMap(v => v.entries), ...partsOf(row)] });
/** The lists of the hub name each file once and leave versions and parts to the thing itself. */
const slim = (row: Wire) => ({ ...full(row), versions: undefined, parts: undefined });
const items = (): LiveItem[] => parseItems(JSON.parse(JSON.stringify(rows.map(slim))));
function library(url: URL) {
  const g = (k: string) => url.searchParams.get(k) ?? "", found = rows.filter(r => (r.title ?? r.id).includes(g("q")));
  const groupOf = (r: Wire) => canonicalGroup(r.group ?? "");
  const groups: Record<string, number> = {}, marks = { waits: 0, approved: 0, old: 0 };
  for (const r of found) { const name = groupOf(r); if (name) groups[name] = (groups[name] ?? 0) + 1; if (r.mark) marks[r.mark]++; }
  const chosen = found.filter(r => (!g("group") || groupOf(r) === g("group")) && (!g("mark") || r.mark === g("mark")) && (!g("app") || (g("app") === "in") === !!r.inApp))
    .sort((a, b) => b.updatedAt - a.updatedAt), page = Number(g("page")) || 1;
  return { items: chosen.slice((page - 1) * per, page * per).map(r => ({ ...full(r), group: groupOf(r), versions: r.versions, files: r.versions * 2 + (r.parts ?? 0), current: r.versions ? entry(r, r.versions, "wide") : null })), page, pages: Math.max(1, Math.ceil(chosen.length / per)), total: chosen.length, counts: { groups, marks, putAway: 0 } };
}
const api = createLiveApi("http://hub.test", async args => {
  const url = new URL(args.path, "http://hub.test");
  if (args.method === "POST") posts.push(`${url.pathname} ${args.body}`); else asked.push(args.path);
  if (refuse.has(url.pathname)) return { status: 503, body: "{}" };
  if (url.pathname === "/live/library") return { status: 200, body: JSON.stringify(library(url)) };
  if (url.pathname === "/live/file") {
    const row = rows.find(r => r.id === url.searchParams.get("item"));
    const file = row && full(row).entries.find(e => e.id === url.searchParams.get("entry"));
    return file ? { status: 200, body: JSON.stringify({ data: btoa("png"), offset: 0, size: 3, sha256: file.sha256 }) } : { status: 404, body: "" };
  }
  const row = rows.find(r => r.id === (url.searchParams.get("id") ?? JSON.parse(args.body ?? "{}").id));
  if (url.pathname === "/live/item") return row ? { status: 200, body: JSON.stringify({ item: full(row) }) } : { status: 404, body: "" };
  if (url.pathname === "/live/mark" && row) { const change = JSON.parse(args.body!); if (change.mark) row.mark = change.mark; if ("current" in change) row.current = change.current; }
  return { status: 200, body: '{"ok":true}' };
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); vi.spyOn(Date, "now").mockReturnValue(NOW);
  near = []; watched = new Set();
  vi.stubGlobal("IntersectionObserver", class { constructor(tell: typeof near[0]) { near.push(tell); } observe(node: Element) { watched.add(node); } unobserve(node: Element) { watched.delete(node); } disconnect() {} });
  asked = []; posts = []; sent = []; refuse = new Set(); silent = new Set(); per = 100;
  rows = [{ id: "fire", group: "Films", mark: "waits", versions: 3, updatedAt: at(15, 30), inApp: { build: "13", since: at(14, 0), version: 2 } },
    { id: "sea", group: "Films", mark: null, versions: 1, updatedAt: at(14, 2) },
    { id: "storm", group: "Films", mark: null, versions: 1, updatedAt: at(14, 1) },
    { id: "walk", group: "Films", mark: null, versions: 1, updatedAt: at(14, 0) },
    { id: "ark", group: "Pictures", mark: "old", versions: 1, updatedAt: at(9, 0, 3) }];
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
let area: SideArea;
const actions = { send: async (text: string) => { if (refuse.has("send")) throw new Error("Open the project's chat to send this message."); sent.push(text); }, draft: async () => {} };
const draw = () => act(async () => root.render(<LivePanel project="alpha" items={items()} api={api} area={area} change={patch => { area = { ...area, ...patch }; }} close={() => {}} actions={actions} />));
const show = async (patch: Partial<SideArea> = {}) => { area = { open: true, view: "live", placement: "side", width: 420, seen: [], dismissed: [], ...patch }; await draw(); };
const button = (name: string) => [...host.querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name)!;
const press = async (name: string) => { await act(async () => button(name).click()); await draw(); };
const alert = () => [...host.querySelectorAll('[role="alert"]')].map(n => n.textContent).join(" ");
const texts = (query: string) => [...host.querySelectorAll(query)].map(n => n.textContent);
const libAsked = () => asked.filter(p => p.startsWith("/live/library"));

it("starts with what waits, then one list of everything else by its last change", async () => {
  await show();
  expect(texts(".live-group h3")).toEqual(["Waits for you 1", "Now 3", "Earlier 1"]);
  expect(host.querySelector(".live-group .live-row-text")!.textContent).toBe("fireFilm, 3 versionsToday 3:30 PM");
  expect(texts('[aria-label="Now"] strong')).toEqual(["sea", "storm", "walk"]);
  expect(host.querySelector('[aria-label="Now"] li')!.querySelector("small")!.textContent).toBe("Film, New picture, today 2:02 PM");
  expect(host.querySelector('[aria-label="Now"] .live-all')).toBeNull();
  expect(texts('[aria-label="Earlier"] h3')).toEqual(["Earlier 1"]);
  await press("Open Earlier");
  expect(texts('[aria-label="Earlier"] strong')).toEqual(["ark"]);
  expect(libAsked()).toEqual(["/live/library?project=alpha"]);
  await press("Filter");
  expect(texts(".live-filters button")).toEqual(["All 5", "App 1", "Films 4"]);
  await press("App 1");
  expect(libAsked()[libAsked().length - 1]).toBe("/live/library?project=alpha&group=App");
  expect(host.querySelectorAll('[aria-label="App"] li')).toHaveLength(1);
});
it("asks the hub for what the app has, so the count is right before every page is here", async () => {
  per = 2; await show(); await press("Filter");
  const select = host.querySelector<HTMLSelectElement>('select[aria-label="In the app"]')!;
  await act(async () => { select.value = "out"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(libAsked()[libAsked().length - 1]).toBe("/live/library?project=alpha&app=out");
  expect(texts(".live-results h3")).toEqual(["Not in the app 4"]); expect(host.querySelectorAll(".live-rows li")).toHaveLength(2);
});
it("reads versions and parts of a list from the numbers on its files", () => {
  const file = (id: string, version: number | null, extra = {}) => ({ id, type: "film", name: id, title: id, at: 9, madeAt: 9, role: version ? "version" : "part", version, ...extra });
  const row = parseItems([{ id: "a", project: "alpha", kind: "media", state: "done", mark: null, current: null, inApp: null, entries: [file("one", 1, { poster: "still" }), file("still", null, { type: "image", role: "version" }), file("tall", 2, { madeAt: 5, changed: "Warmer" }), file("wide", 2), file("key", null, { type: "image" })] }])[0];
  expect(row.versions!.map(v => [v.version, v.madeAt, v.changed, v.entries.map(e => e.id)])).toEqual([[1, 9, "", ["one"]], [2, 5, "Warmer", ["tall", "wide"]]]);
  expect(row.parts!.map(e => e.id)).toEqual(["key"]); expect(row.inApp).toBeNull();
  expect(displayEntries(row).map(e => e.id)).toEqual(["one", "tall", "wide"]);
});
it("asks once for what waits when page one does not hold it, and again when its count changes", async () => {
  rows = Array.from({ length: 6 }, (_, i): Wire => ({ id: `w${i + 1}`, group: "Films", mark: "waits", versions: 1, updatedAt: at(15, i + 1) }));
  per = 4; await show(); await draw(); await draw();
  const waits = () => asked.filter(p => p.endsWith("&mark=waits"));
  expect(texts('[aria-label="Waits for you"] strong')).toEqual(["w6", "w5", "w4", "w3"]);
  expect(waits()).toHaveLength(1);
  expect(host.querySelector('[aria-label="Waits for you"] .live-all')!.textContent!.trim()).toBe("2 more");
  // Approved on the phone, while page one stays as it is.
  rows[0].mark = "approved"; vi.mocked(Date.now).mockReturnValue(NOW + 5_000); await draw();
  await act(async () => { await new Promise(r => setTimeout(r, 30)); });
  expect(waits()).toHaveLength(2);
  expect(host.querySelector('[aria-label="Waits for you"] .live-all')!.textContent!.trim()).toBe("1 more");
  expect(texts('[aria-label="Waits for you"] strong')).toEqual(["w6", "w5", "w4", "w3"]);
});
it("shows the newest file it is made from while there is no version yet", async () => {
  const part = { ...entry(rows[0], 1, null), id: "key", title: "Key picture", role: "part", version: null }, item = parseItems([{ ...full({ ...rows[0], versions: 0, state: "running" }), entries: [part], parts: [part] }])[0];
  await act(async () => root.render(<LiveThing item={item} api={api} project="alpha" library reload={() => {}} widen={() => {}} actions={actions} />));
  expect(host.querySelector(".live-stage")!.textContent).not.toContain("Waiting for the first picture"); expect(button("Open Key picture large")).toBeDefined();
  expect(host.querySelector(".live-versions")).toBeNull();
});
it("does not ask for page two before the end of the list is near, and keeps the extra pages when news come", async () => {
  rows = Array.from({ length: 4 }, (_, i): Wire => ({ id: `t${i}`, group: "Films", mark: null, versions: 1, updatedAt: at(16, i) }));
  per = 2; await show();
  expect(host.querySelectorAll('[aria-label="Now"] li')).toHaveLength(2);
  expect(host.querySelector(".live-further")).not.toBeNull();
  expect(asked.filter(p => p.includes("page=2"))).toHaveLength(0);
  await act(async () => near[near.length - 1]([...watched].filter(n => n.className === "live-further").map(target => ({ target, isIntersecting: true }))));
  expect(asked.filter(p => p.includes("page=2"))).toHaveLength(1);
  expect(host.querySelectorAll('[aria-label="Now"] li')).toHaveLength(4);
  expect(mergeFirst([{ id: "b" }, { id: "a" }], [{ id: "a" }, { id: "c" }]).map(i => i.id)).toEqual(["b", "a", "c"]);
});
it("shows the first twelve of the one list, then Show more opens the rest", async () => {
  rows = Array.from({ length: 14 }, (_, i): Wire => ({ id: `t${i}`, title: `Thing ${i}`, group: "Films", mark: null, versions: 1, updatedAt: at(16, 0) - i * 60_000 }));
  await show();
  expect(texts('[aria-label="Now"] h3')).toEqual(["Now 14"]);
  expect(texts('[aria-label="Now"] strong')).toHaveLength(12);
  expect(texts('[aria-label="Now"] strong')[0]).toBe("Thing 0");
  await press("Show more");
  expect(texts('[aria-label="Now"] strong')).toHaveLength(14);
  expect(texts('[aria-label="Now"] strong')).toEqual(Array.from({ length: 14 }, (_, i) => `Thing ${i}`));
  expect(button("Show more")).toBeUndefined();
});
it("news that wait their turn do not bring back the filter from before", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await show(); await draw(); await press("Filter"); await act(async () => button("Films 4").click());
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    const reads = libAsked().filter(p => !p.endsWith("&mark=waits"));
    expect(reads).toContain("/live/library?project=alpha&group=Films");
    expect(reads.every(p => p === "/live/library?project=alpha" || p.includes("group=Films"))).toBe(true);
    expect(host.querySelectorAll('[aria-label="Films"] li')).toHaveLength(4);
  } finally { vi.useRealTimers(); }
});
it("keeps running things in the one list, ordered by their last change like everything else", async () => {
  rows = [
    { id: "fire", group: "Films", mark: "waits", versions: 3, updatedAt: at(15, 30) },
    { id: "sea", group: "Films", mark: null, versions: 1, state: "running", updatedAt: at(14, 2) },
    { id: "storm", group: "Films", mark: null, versions: 1, updatedAt: at(14, 1) },
    { id: "walk", group: "Films", mark: null, versions: 1, updatedAt: at(14, 0) },
    { id: "render", group: "Models", mark: null, versions: 0, parts: 1, state: "running", updatedAt: at(10, 0) },
  ];
  await show();
  expect(texts('[aria-label="Now"] strong')).toEqual(["sea", "storm", "walk", "render"]);
  expect(texts('[aria-label="Now"] h3')).toEqual(["Now 4"]);
});
it("lets go of files nobody shows when a new one needs the room", async () => {
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:x"); const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const files = new LiveFiles(async (_p, _i, id, offset, length) => ({ data: btoa("x".repeat(length)), offset, size: 6, sha256: id }), 13), file = (id: string) => ({ ...entry(rows[0], 1, null), type: "image" as const, poster: null, role: undefined, format: null, id, sha256: id, size: 6 });
  const free = files.use("alpha", "one", file("a"));
  await files.get("alpha", "one", file("a")); await files.get("alpha", "one", file("b")); await files.get("alpha", "one", file("c"));
  expect(revoke).toHaveBeenCalledTimes(1);
  const other = files.use("alpha", "one", file("c")); await expect(files.get("alpha", "one", file("d"))).rejects.toThrow("memory limit");
  free(); other(); await expect(files.get("alpha", "one", file("d"))).resolves.toBe("blob:x");
});
it("says nothing about the app in a project that never named a build", async () => {
  rows = rows.map(r => ({ ...r, inApp: null })); await show();
  expect(host.textContent).not.toContain("the app");
});
it("says nothing about the app when the hub does not, and only a null means not in the app", async () => {
  silent = new Set(["sea", "ark"]); await show(); await press("Filter"); await press("Films 4");
  expect(texts('[aria-label="Films"] li').map(t => /Not in the app|In the app/.exec(t!)?.[0])).toEqual(["In the app", undefined, "Not in the app", "Not in the app"]);
  expect(host.querySelector('[aria-label="In the app"]')).not.toBeNull();
  await show({ selected: "ark" }); expect(texts(".live-about small")).not.toContain("In the app");
  await show({ selected: "storm" }); expect(texts(".live-about > div:not(.live-answer)")).toContain("In the appNot in the app yet.");
});
it("has no choice by app with a hub that says nothing about it", async () => {
  silent = new Set(rows.map(r => r.id)); await show(); await press("Filter");
  expect(host.querySelector('[aria-label="Mark"]')).not.toBeNull(); expect(host.querySelector('[aria-label="In the app"]')).toBeNull();
  expect(host.textContent).not.toMatch(/in the app/i);
});
it("a search without a result, an empty library and a lost hub each say what to do", async () => {
  await show();
  const input = host.querySelector("input")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "whale"); input.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(r => setTimeout(r, 300)); });
  expect(host.textContent).toContain("Nothing found for “whale”. Try another word.");
  await press("Show everything"); expect(host.textContent).not.toContain("Nothing found");
  await act(async () => root.unmount()); root = createRoot(host); rows = []; await show();
  expect(host.textContent).toContain("Nothing here yet. What agents make in alpha will appear here.");
  await act(async () => root.unmount()); root = createRoot(host); refuse.add("/live/library"); await show();
  expect(alert()).toContain("The hub does not answer. Check your connection.");
});
it("a page keeps its place and what stands below it scrolls alone", async () => {
  await act(async () => root.render(<LiveThing item={{ ...items()[0], kind: "page", url: "https://remote.example" }} api={api} project="alpha" library reload={() => {}} widen={() => {}} actions={actions} browser={<p>The page</p>} />));
  const below = host.querySelector("[data-page] .live-below")!;
  expect(host.querySelector(".live-stage")!.textContent).toContain("The page"); expect(below.querySelectorAll(".live-versions li")).toHaveLength(3);
  expect(below.contains(host.querySelector(".live-stage"))).toBe(false); expect(below.contains(button("Looks good"))).toBe(true);
});
it("in a low window a page asks for no more height than its stage has, because nothing cuts a page the system draws", async () => {
  const style = document.createElement("style"); style.textContent = ["live.css", "library.css"].map(file => readFileSync(join(import.meta.dirname, file), "utf8")).join("\n"); document.head.append(style);
  try {
    await act(async () => root.render(<LiveThing item={{ ...items()[0], kind: "page", url: "https://remote.example" }} api={api} project="alpha" library reload={() => {}} widen={() => {}} actions={actions} browser={<p>The page</p>} />));
    const least = (query: string) => parseFloat(getComputedStyle(host.querySelector(query)!).minHeight) || 0;
    expect(least(".live-page")).toBeLessThanOrEqual(least(".live-stage"));
    // The stage gives way first: what stands below it has at most 45% and keeps the rest of the room for the page.
    expect(least(".live-stage")).toBe(0); expect(getComputedStyle(host.querySelector(".live-below")!).maxHeight).toBe("45%");
  } finally { style.remove(); }
});
it("a thing that is gone leads back to the library with a word about it", async () => {
  await show({ selected: "lost" }); await draw();
  expect(host.textContent).toContain("That is no longer in Live."); expect(area.selected).toBeUndefined();
});
it("shows the newest version with what changed and what the app has, and an older one on demand", async () => {
  await show({ selected: "fire" });
  expect(texts(".live-about > div:not(.live-answer)")).toEqual(["What changedChange 3", "In the appThe app still has version 2, since build 13."]);
  expect(texts(".live-versions strong")).toEqual(["Version 3", "Version 2", "Version 1"]);
  expect(button("Wide, for iPad").getAttribute("aria-pressed")).toBe("true");
  await press("Show version 2");
  expect(host.querySelector(".live-past")!.textContent).toContain("You see version 2, from today 10:02 AM.");
  expect(host.textContent).toContain("The app has this version, since build 13.");
  expect(button("Looks good")).toBeUndefined(); expect(button("Compare with version 3")).toBeDefined();
});
it("Looks good marks it and tells the maker; what failed is named, and only that is done again", async () => {
  await show({ selected: "fire" });
  refuse.add("/live/mark"); await press("Looks good");
  expect(sent).toEqual(["Looks good: fire"]); expect(host.querySelector(".live-approved")).toBeNull();
  expect(alert()).toContain("claude-2 got your message, but it is not marked as approved. The hub did not keep it.");
  refuse.clear(); await press("Looks good");
  expect(sent).toHaveLength(1); expect(rows[0].mark).toBe("approved");
  expect(host.querySelector(".live-approved")!.textContent).toBe(" Approved today 4:00 PM");
});
it("says when it is approved but the message did not go out", async () => {
  await show({ selected: "fire" }); refuse.add("send"); await press("Looks good");
  expect(rows[0].mark).toBe("approved");
  expect(alert()).toContain("It is marked as approved, but claude-2 did not get your message. Open the project's chat");
  refuse.clear(); await press("Send the message again");
  expect(sent).toEqual(["Looks good: fire"]); expect(posts.filter(p => p.startsWith("/live/mark"))).toHaveLength(1);
});
it("going back asks first, and choosing the newest again follows the newest", async () => {
  await show({ selected: "fire" }); await press("Compare version 2 with version 3");
  expect(area.placement).toBe("wide");
  await press("Go back to this one"); expect(posts).toEqual([]);
  expect(document.activeElement).toBe(button("Keep version 3")); await press("Yes, go back to it");
  expect(rows[0].current).toBe("fire-2wide");
  expect(sent).toEqual(["Go back to version 2: fire"]);
  await press("Go back to this one"); await press("Yes, go back to it");
  expect(rows[0].current).toBeNull(); expect(sent[1]).toBe("Go back to version 3: fire"); expect(trouble()).toBe("");
});
const trouble = () => texts(".live-compare-trouble [role=alert]").join(" ");
const goBack = async () => { await press("Go back to this one"); await press("Yes, go back to it"); }, marked = () => posts.filter(p => p.startsWith("/live/mark"));
it("going back tells the maker; a message that did not go out can be sent alone", async () => {
  await show({ selected: "fire" }); await press("Compare version 2 with version 3");
  refuse.add("send"); await goBack();
  expect(rows[0].current).toBe("fire-2wide"); expect(sent).toEqual([]);
  expect(trouble()).toBe("Version 2 is the current one now, but claude-2 did not get your message. Open the project's chat to send this message.");
  await press("Send the message about version 2 again"); expect(trouble()).toContain("claude-2 did not get your message");
  refuse.clear(); await press("Send the message about version 2 again");
  expect(sent).toEqual(["Go back to version 2: fire"]); expect(marked()).toHaveLength(1);
  expect(trouble()).toBe(""); expect(button("Send the message about version 2 again")).toBeUndefined();
});
it("says when the message about going back went out but the version stayed, and does only that again", async () => {
  await show({ selected: "fire" }); await press("Compare version 2 with version 3");
  refuse.add("/live/mark"); await goBack();
  expect(sent).toHaveLength(1); expect(trouble()).toBe("claude-2 got your message, but version 3 is still the current one. The hub did not keep it. Press Go back to this one again.");
  refuse.clear(); await goBack();
  expect(rows[0].current).toBe("fire-2wide"); expect(sent).toEqual(["Go back to version 2: fire"]); expect(trouble()).toBe("");
});
it("says when neither half of going back worked", async () => {
  await show({ selected: "fire" }); await press("Compare version 2 with version 3");
  refuse.add("/live/mark").add("send"); await goBack();
  expect(trouble()).toContain("Neither worked. Version 3 is still the current one: The hub did not keep it. No message: Open the project's chat");
  refuse.clear(); await goBack(); expect(sent).toHaveLength(1); expect(rows[0].current).toBe("fire-2wide");
});
function TimeLine() {
  const node = useRef<HTMLDivElement>(null), player = usePlayer(node);
  return <><div ref={node} {...player.events}><video data-short /><video data-long /></div><PlayBar player={player} name="both" /></>;
}
it("two films share one time line: the longest leads, a shorter one waits on its end", async () => {
  await act(async () => root.render(<TimeLine />));
  const [short, long] = [...host.querySelectorAll("video")], playing = new Set<Element>();
  for (const [node, duration] of [[short, 36], [long, 40]] as const) Object.defineProperties(node, { duration: { value: duration }, currentTime: { value: 0, writable: true }, play: { value: async () => { playing.add(node); } }, pause: { value: () => { playing.delete(node); } } });
  const say = (node: HTMLVideoElement, event: string) => act(async () => { node.dispatchEvent(new Event(event)); });
  await say(long, "loadedmetadata"); expect(texts(".live-playbar > span")).toEqual(["0:00", "0:40"]);
  await act(async () => button("Play").click()); expect(playing.size).toBe(2);
  long.currentTime = 19; await say(long, "timeupdate");
  expect(short.currentTime).toBe(19); expect(texts(".live-playbar > span")[0]).toBe("0:19");
  playing.delete(short); short.currentTime = 36; await say(short, "ended"); expect(button("Pause")).toBeDefined();
  long.currentTime = 38; await say(long, "timeupdate"); expect(short.currentTime).toBe(36);
  await say(long, "ended"); expect(playing.size).toBe(0); expect(button("Play")).toBeDefined();
});
it("reads versions of an older hub from its files, and never takes a preview picture for one", () => {
  const file = (id: string, type: string, extra = {}) => ({ id, type, name: id, title: id, at: 1, ...extra });
  const old = parseItems([{ id: "a", project: "alpha", kind: "media", state: "done", entries: [file("still", "image"), file("film", "film", { poster: "still" }), file("next", "film")] }])[0];
  expect(versionsOf(old).map(v => [v.version, v.entries[0].id])).toEqual([[2, "next"], [1, "film"]]);
  const many = parseItems([{ id: "a", project: "alpha", kind: "media", state: "done", entries: Array.from({ length: 90 }, (_, i) => file(`f${i}`, "image")) }])[0];
  expect(versionsOf(many)).toHaveLength(90);
});
it("writes times as 3:30 PM and takes no other answer for a library", () => {
  expect([at(15, 30), at(23, 58, 1), at(15, 30, 18)].map(t => dayTime(t, NOW).replace(/\s/g, " "))).toEqual(["today 3:30 PM", "yesterday 11:58 PM", "Dec 12, 3:30 PM"]);
  expect(parseLibrary({ items: [], ok: true })).toBeNull();
});
it("counts parts and shows the newest part picture, while an empty item still says No files yet", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:part-thumb");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  rows = [
    { id: "demerzel", title: "Demerzel in 3D, second try", group: "Models", mark: null, versions: 0, parts: 9, updatedAt: at(16, 0) },
    { id: "empty", title: "Empty draft", group: "Other", mark: null, versions: 0, parts: 0, updatedAt: at(15, 0) },
  ];
  await show({ width: 320 });
  const row = (name: string) => [...host.querySelectorAll('[aria-label="Now"] li')].find(li => li.textContent!.includes(name))!;
  expect(row("Demerzel").textContent!).toContain("Model, New picture, today 4:00 PM");
  expect(row("Demerzel").textContent!).not.toContain("No files yet");
  expect(row("Empty draft").textContent!).toContain("No files yet");
  await act(async () => {
    for (const tell of near) tell([...watched].map(target => ({ target, isIntersecting: true })));
    await new Promise(r => setTimeout(r, 30));
  });
  expect(row("Demerzel").querySelector(".live-still img")?.getAttribute("src")).toBe("blob:part-thumb");
  expect(asked.some(p => p.includes("/live/file?") && p.includes("item=demerzel") && p.includes("entry=demerzel-part-9"))).toBe(true);
  expect(row("Empty draft").querySelector(".live-still img")).toBeNull();
  expect(asked.some(p => p.includes("item=empty") || p.includes("id=empty"))).toBe(false);
});
it("loads a parts-only item's newest picture via LiveThumb even before the live feed arrives", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:part-fallback");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  rows = [{ id: "solo", title: "Solo parts", group: "Pictures", mark: null, versions: 0, parts: 9, updatedAt: at(16, 0) }];
  area = { open: true, view: "live", placement: "side", width: 320, seen: [], dismissed: [] };
  await act(async () => root.render(<LivePanel project="alpha" items={[]} api={api} area={area} change={patch => { area = { ...area, ...patch }; }} close={() => {}} actions={actions} />));
  expect(texts(".live-rows li")).toHaveLength(1);
  expect(host.querySelector(".live-rows li")!.textContent).toContain("9 pictures");
  await act(async () => {
    for (const tell of near) tell([...watched].map(target => ({ target, isIntersecting: true })));
    await new Promise(r => setTimeout(r, 30));
  });
  expect(host.querySelector(".live-rows .live-still img")?.getAttribute("src")).toBe("blob:part-fallback");
  expect(asked.some(p => p.includes("/live/file?") && p.includes("entry=solo-part-9"))).toBe(true);
});
it("folds what is decided into Done and what went quiet out of the one list, newest first when opened", async () => {
  rows = [
    { id: "archived", title: "Archived newest", group: "Screens", mark: null, versions: 1, updatedAt: at(17, 0, 3) },
    { id: "plain-new", title: "Plain new", group: "Screens", mark: null, versions: 1, updatedAt: at(16, 0) },
    { id: "chosen-new", title: "Chosen new", group: "Screens", mark: "approved", versions: 1, updatedAt: at(15, 0) },
    { id: "chosen-old", title: "Chosen old", group: "Screens", mark: "approved", versions: 1, updatedAt: at(10, 0) },
    { id: "waiting-old", title: "Waiting old", group: "Screens", mark: "waits", versions: 0, parts: 1, updatedAt: at(11, 0) },
  ];
  await show({ width: 320 });
  expect(texts('[aria-label="Waits for you"] strong')).toEqual(["Waiting old"]);
  expect(texts('[aria-label="Now"] strong')).toEqual(["Plain new"]);
  expect(texts('[aria-label="Earlier"] h3')).toEqual(["Earlier 1"]);
  await press("Open Earlier");
  expect(texts('[aria-label="Earlier"] strong')).toEqual(["Archived newest"]);
  // Nothing decided stands in the main list; approved things are counted in Done.
  expect(host.querySelector('[aria-label="Approved"]')).toBeNull();
  const doneLine = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Done, "))!;
  expect(doneLine.textContent).toContain("Done, 2");
  await act(async () => doneLine.click());
  expect(host.querySelector(".live-shelf")).not.toBeNull();
  expect(texts('[aria-label="You said yes"] strong')).toEqual(["Chosen new", "Chosen old"]);
  expect(host.querySelector('[aria-label="You said yes"] li')!.textContent).toContain("You said yes, today 4:00 PM");
});
it("moves an old thing to the top of the one list when a new picture lands in it", async () => {
  rows = [
    { id: "face", title: "Face rounds", group: "Trantor app", mark: null, versions: 1, updatedAt: at(9, 0, 5) },
    { id: "film", title: "Opening film", group: "Films", mark: null, versions: 1, updatedAt: at(15, 0) },
    { id: "page", title: "Landing page", group: "Pages", mark: null, versions: 1, updatedAt: at(14, 0) },
  ];
  await show();
  expect(texts('[aria-label="Now"] strong')).toEqual(["Opening film", "Landing page"]);
  expect(texts('[aria-label="Earlier"] h3')).toEqual(["Earlier 1"]);
  // The agent adds a new picture: the thing jumps to the top of the one list.
  rows[0] = { ...rows[0], versions: 2, updatedAt: at(16, 0) };
  vi.mocked(Date.now).mockReturnValue(NOW + 5_000);
  await draw();
  await act(async () => { await new Promise(r => setTimeout(r, 30)); });
  expect(texts('[aria-label="Now"] strong')).toEqual(["Face rounds", "Opening film", "Landing page"]);
  expect(host.querySelector('[aria-label="Earlier"]')).toBeNull();
  expect(texts('[aria-label="Now"] li')[0]).toContain("App, New picture, today 4:00 PM");
});
it("merges the near-equal app picture names into one App group", async () => {
  const names = ["Pictures", "App pictures", "Screens", "Trantor screens", "Trantor app", "iPhone UI"];
  rows = [
    ...names.map((name, i): Wire => ({ id: `g${i}`, title: `Thing ${i}`, group: name, mark: null, versions: 1, updatedAt: at(15, i) })),
    { id: "g6", title: "A film", group: "Films", mark: null, versions: 1, updatedAt: at(15, 6) },
  ];
  await show(); await press("Filter");
  expect(texts(".live-filters button")).toEqual(["All 7", "App 6", "Films 1"]);
  await press("App 6");
  expect(libAsked()[libAsked().length - 1]).toBe("/live/library?project=alpha&group=App");
  expect(texts(".live-results h3")).toEqual(["App 6"]);
  expect(host.querySelectorAll('[aria-label="App"] li')).toHaveLength(6);
});
it("draws the same one list in the wide panel, with what came last in each row", async () => {
  await show({ placement: "wide" });
  expect(texts(".live-group h3")).toEqual(["Waits for you 1", "Now 3", "Earlier 1"]);
  const tiles = texts(".live-tiles strong");
  expect(tiles).toEqual(["sea", "storm", "walk"]);
  expect(host.querySelector(".live-tiles li")!.textContent).toContain("Film, New picture, today 2:02 PM");
});
it("brings one back to the same list, filter and scroll after leaving a thing", async () => {
  rows = Array.from({ length: 20 }, (_, i): Wire => ({ id: `t${i}`, title: `Thing ${i}`, group: "Films", mark: null, versions: 1, updatedAt: at(16, i) }));
  await show(); await press("Filter"); await press("Films 20");
  expect(texts(".live-results h3")).toEqual(["Films 20"]);
  const body = () => host.querySelector(".live-library-body")!;
  await act(async () => { body().scrollTop = 50; body().dispatchEvent(new Event("scroll", { bubbles: true })); });
  await show({ selected: "t10" });
  // #19542 drawing A: the title stands in the one meta line under the headline, no title h2 anymore.
  expect(host.querySelector(".live-ask-meta")!.textContent).toContain("Thing 10");
  await show();
  expect(texts(".live-results h3")).toEqual(["Films 20"]);
  expect(texts('[aria-label="Films"] strong')[0]).toBe("Thing 19");
  expect(body().scrollTop).toBe(50);
});
it("counts 1 of N from the newest entry when a thing opens large", async () => {
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:large");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  rows = [{ id: "solo", title: "Solo parts", group: "Pictures", mark: null, versions: 0, parts: 9, updatedAt: at(16, 0) }];
  await show({ selected: "solo" });
  await act(async () => {
    for (const tell of near) tell([...watched].map(target => ({ target, isIntersecting: true })));
    await new Promise(r => setTimeout(r, 30));
  });
  expect(button("Open Part 9 large")).toBeDefined();
  await press("Open Part 9 large");
  const dialog = document.querySelector('[role="dialog"]')!;
  expect(dialog.querySelector('[role="status"]')!.textContent).toContain("Part 9, 1 of 9");
});
