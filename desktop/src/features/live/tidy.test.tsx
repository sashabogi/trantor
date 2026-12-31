// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createLiveApi } from "./api";
import { LivePanel } from "./LivePanel";
import { LiveSettings, DEFAULT_LIVE_PREFERENCES } from "./LiveSettings";
import { parseItems, type LiveItem } from "./model";
import type { SideArea } from "./useLiveWorkspace";

const NOW = new Date(2026, 11, 31, 1, 4).getTime();
const at = (h: number, m: number) => new Date(2026, 11, 31, h, m).getTime();

type Row = {
  id: string;
  project: string;
  title: string;
  by: string;
  kind: "media" | "job";
  state: "running" | "done" | "stopped";
  group: string;
  mark: "waits" | "approved" | "old" | null;
  markAt: number | null;
  waitReason?: string;
  newSinceApproval?: number;
  newSincePutAway?: number;
  seen?: boolean;
  putAway: { by: string; at: number; reason: "approved" | "chat" | "put_away" | "newer_round" | "card_done"; detail: string; batchId?: string } | null;
  chatAnswer?: { text: string; at: number; by: string } | null;
  tidyReason?: "approved" | "chat" | "newer_round" | "card_done";
  updatedAt: number;
};

type PostBody = { project?: string; id?: string; batchId?: string; keep?: { project: string; id: string }[] };
let rows: Row[];
let sent: string[];
let posts: { path: string; body: PostBody }[];
let host: HTMLDivElement;
let root: Root;
let area: SideArea;
let perPage = 100;
let donePageLimit = 100;

function wireItem(r: Row) {
  const entry = {
    id: `${r.id}-e1`, type: "image", title: "Preview", name: "preview.png",
    mime: "image/png", size: 3, sha256: `${r.id}sha`, at: r.updatedAt,
    madeAt: r.updatedAt, changed: "", format: null, role: "version", version: 1, poster: null,
    afterApproval: false,
  };
  const extraEntry = (r.newSinceApproval ?? 0) > 0 ? [{
    id: `${r.id}-e2`, type: "image", title: "After yes shot", name: "after.png",
    mime: "image/png", size: 3, sha256: `${r.id}sha2`, at: r.updatedAt + 1000,
    madeAt: r.updatedAt + 1000, changed: "Narrow check", format: null, role: "version", version: 2, poster: null,
    afterApproval: true,
  }] : [];
  const entries = [entry, ...extraEntry];
  return {
    id: r.id, project: r.project, title: r.title, by: r.by, machine: "", place: "",
    kind: r.kind, state: r.state, step: r.state === "running" ? "Rendering" : "",
    stepNumber: 0, stepTotal: 0, progress: r.state === "running" ? 0.64 : null,
    startedAt: r.updatedAt - 60_000, updatedAt: r.updatedAt, endedAt: r.state === "running" ? null : r.updatedAt,
    costText: "", leftText: "", note: "", problem: null, offers: [], savedIn: "", url: "", log: [],
    rev: 1, seen: r.seen ?? true, group: r.group, mark: r.mark, markAt: r.markAt, markBy: "owner",
    waitReason: r.waitReason ?? "", newSinceApproval: r.newSinceApproval ?? 0, newSincePutAway: r.newSincePutAway ?? 0,
    putAway: r.putAway, chatAnswer: r.chatAnswer ?? null,
    current: null, inApp: null,
    entries,
    versions: entries.map((e, i) => ({ version: i + 1, madeAt: e.madeAt, changed: e.changed, entries: [e] })),
    parts: [],
  };
}

function makeApi() {
  let batchSeq = 0;
  return createLiveApi("http://hub.test", async args => {
    const url = new URL(args.path, "http://hub.test");
    const body: PostBody = args.body ? JSON.parse(args.body) : {};
    if (args.method === "POST") posts.push({ path: url.pathname, body });

    if (url.pathname === "/live/library") {
      const proj = url.searchParams.get("project") ?? "";
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const group = url.searchParams.get("group") ?? "";
      const mark = url.searchParams.get("mark") ?? "";
      const shelf = url.searchParams.get("shelf") ?? "active";
      const page = Math.max(1, Number(url.searchParams.get("page")) || 1);
      const mine = rows.filter(r => r.project === proj && (!q || r.title.toLowerCase().includes(q)));
      const groups: Record<string, number> = {};
      const marks = { waits: 0, approved: 0, old: 0 };
      let putAway = 0;
      for (const r of mine) {
        if (r.putAway) putAway++;
        else {
          groups[r.group] = (groups[r.group] ?? 0) + 1;
          if (r.mark) marks[r.mark]++;
        }
      }
      const chosen = mine
        .filter(r => (!group || r.group === group) && (!mark || r.mark === mark) &&
          (shelf === "all" || (shelf === "done" ? Boolean(r.putAway) : !r.putAway)))
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return {
        status: 200,
        body: JSON.stringify({
          items: chosen.slice((page - 1) * perPage, page * perPage).map(r => {
            const w = wireItem(r);
            return { ...w, versions: w.versions.length, files: w.entries.length, current: w.entries[0], poster: null };
          }),
          page, pages: Math.max(1, Math.ceil(chosen.length / perPage)), total: chosen.length, counts: { groups, marks, putAway },
        }),
      };
    }
    if (url.pathname === "/live/item") {
      const r = rows.find(x => x.project === url.searchParams.get("project") && x.id === url.searchParams.get("id"));
      return r ? { status: 200, body: JSON.stringify({ item: wireItem(r) }) } : { status: 404, body: "{}" };
    }
    if (url.pathname === "/live/done") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const shelved = rows.filter(r => r.putAway && (!q || r.title.toLowerCase().includes(q) || r.project.toLowerCase().includes(q)));
      const hasNew = shelved.some(r => ((r.newSinceApproval ?? 0) > 0 || (r.newSincePutAway ?? 0) > 0) && !(r.seen ?? true));
      return { status: 200, body: JSON.stringify({ items: shelved.slice(0, donePageLimit).map(wireItem), total: shelved.length, hasNew }) };
    }
    if (url.pathname === "/live/tidy" && args.method === "GET") {
      const cand = rows.filter(r => !r.putAway && r.state !== "running" && r.tidyReason);
      return {
        status: 200,
        body: JSON.stringify({
          items: cand.map(r => {
            const w = wireItem(r);
            return {
              project: r.project, id: r.id, title: r.title, by: r.by, kind: r.kind,
              updatedAt: r.updatedAt, endedAt: r.updatedAt, mark: r.mark, markAt: r.markAt, markBy: "owner",
              reason: r.tidyReason, reasonAt: r.markAt ?? r.updatedAt, detail: "",
              files: w.entries.length, current: w.entries[0] ?? null, poster: null,
            };
          }),
          total: cand.length,
          projects: new Set(cand.map(r => r.project)).size,
        }),
      };
    }
    if (url.pathname === "/live/file") {
      const itemId = url.searchParams.get("item") ?? "";
      const entryId = url.searchParams.get("entry") ?? "";
      const r = rows.find(x => x.id === itemId);
      const entry = r ? wireItem(r).entries.find(e => e.id === entryId) : null;
      return entry
        ? { status: 200, body: JSON.stringify({ data: btoa("png"), offset: 0, size: 3, sha256: entry.sha256 }) }
        : { status: 404, body: "{}" };
    }
    if (url.pathname === "/live/tidy" && args.method === "POST") {
      const keep = new Set((body.keep ?? []).map(k => `${k.project}:${k.id}`));
      const batchId = `batch-${++batchSeq}`;
      const moved: { project: string; id: string }[] = [];
      for (const r of rows) {
        if (!r.putAway && r.state !== "running" && r.tidyReason && !keep.has(`${r.project}:${r.id}`)) {
          r.putAway = { by: "owner", at: NOW, reason: r.tidyReason, detail: "", batchId };
          moved.push({ project: r.project, id: r.id });
        }
      }
      return { status: 200, body: JSON.stringify({ ok: true, batchId, count: moved.length, items: moved }) };
    }
    if (url.pathname === "/live/tidy/undo" && args.method === "POST") {
      let count = 0;
      for (const r of rows) {
        if (r.putAway?.batchId === body.batchId) { r.putAway = null; count++; }
      }
      return { status: 200, body: JSON.stringify({ ok: true, batchId: body.batchId, count, items: [] }) };
    }
    if (url.pathname === "/live/put-away") {
      const r = rows.find(x => x.project === body.project && x.id === body.id);
      if (r) r.putAway = { by: "owner", at: NOW, reason: "put_away", detail: "" };
      return { status: 200, body: JSON.stringify({ item: r ? wireItem(r) : null }) };
    }
    if (url.pathname === "/live/bring-back") {
      const r = rows.find(x => x.project === body.project && x.id === body.id);
      if (r) r.putAway = null;
      return { status: 200, body: JSON.stringify({ item: r ? wireItem(r) : null }) };
    }
    if (url.pathname === "/live/seen") {
      const r = rows.find(x => x.project === body.project && x.id === body.id);
      if (r) r.seen = true;
      return { status: 200, body: '{"ok":true,"seen":true}' };
    }
    return { status: 200, body: '{"ok":true}' };
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => { storage.set(k, v); } });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(Date, "now").mockReturnValue(NOW);
  sent = [];
  posts = [];
  perPage = 100;
  donePageLimit = 100;
  rows = [
    { id: "cut3", project: "trantor", title: "Opening scene, cut 3", by: "claude:trantor", kind: "media", state: "done", group: "Films", mark: "waits", markAt: at(0, 42), putAway: null, updatedAt: at(0, 42) },
    { id: "light", project: "trantor", title: "Studio lighting test", by: "gemini:trantor", kind: "media", state: "done", group: "Pictures", mark: null, markAt: null, putAway: null, updatedAt: at(0, 48) },
    { id: "old1", project: "trantor", title: "Machines panel", by: "gemini:trantor", kind: "media", state: "done", group: "Screens", mark: "approved", markAt: at(0, 9), newSinceApproval: 2, putAway: { by: "owner", at: at(0, 9), reason: "approved", detail: "" }, updatedAt: at(0, 12) },
    { id: "chat1", project: "trantor", title: "Voice room screen", by: "claude:trantor", kind: "media", state: "done", group: "Screens", mark: null, markAt: null, chatAnswer: { text: "Looks good — keep the soft glow.", at: at(0, 57), by: "owner" }, putAway: { by: "owner", at: at(0, 57), reason: "chat", detail: "Looks good — keep the soft glow." }, updatedAt: at(0, 57) },
    { id: "tidy1", project: "trantor", title: "Live film player controls", by: "gemini:trantor", kind: "media", state: "done", group: "Screens", mark: null, markAt: null, tidyReason: "card_done", putAway: null, updatedAt: at(0, 20) },
    { id: "tidy2", project: "short-film", title: "Title card, draft 2", by: "claude:short-film", kind: "media", state: "done", group: "Films", mark: "old", markAt: at(0, 10), tidyReason: "newer_round", putAway: null, updatedAt: at(0, 10) },
  ];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const feed = (): LiveItem[] => parseItems(JSON.parse(JSON.stringify(rows.filter(r => r.project === "trantor").map(wireItem))));
const actions = { send: async (text: string) => { sent.push(text); }, draft: async () => {} };

async function renderPanel(api = makeApi(), patch: Partial<SideArea> = {}) {
  area = { open: true, view: "live", placement: "side", width: 420, seen: [], dismissed: [], ...patch };
  const redraw = async () => act(async () => {
    root.render(<LivePanel project="trantor" items={feed()} api={api} area={area} change={p => { area = { ...area, ...p }; }} close={() => {}} actions={actions} />);
  });
  await redraw();
  return redraw;
}

const findButton = (label: string) => [...host.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === label || b.textContent?.trim() === label);

it("shows Done closed line, row Put away, Tidy up with Keep and Undo, and Done shelf with Bring back", async () => {
  const api = makeApi();
  const redraw = await renderPanel(api);

  // Closed Done line at bottom shows "Done, 2" (cross-project shelved count).
  expect(host.textContent).toContain("Done, 2");
  // Header shows Tidy up 2 button.
  expect(findButton("Tidy up 2")).toBeDefined();

  // Put away right on a row sends no chat message and moves item to Done.
  const rowPutAway = host.querySelector<HTMLButtonElement>('button[aria-label="Put away Studio lighting test"]');
  expect(rowPutAway).not.toBeNull();
  await act(async () => rowPutAway!.click());
  await redraw();
  expect(sent).toEqual([]);
  expect(posts.some(p => p.path === "/live/put-away" && p.body.id === "light")).toBe(true);

  // Open Tidy up across projects, toggle Keep on Title card, draft 2, then Move 1 to Done + Undo.
  await act(async () => findButton("Tidy up 2")!.click());
  expect(host.textContent).toContain("Tidy up all projects");
  expect(host.textContent).toContain("its card is finished");
  expect(host.textContent).toContain("a newer round replaced it");
  const keepBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Keep Title card, draft 2"]');
  expect(keepBtn).not.toBeNull();
  await act(async () => keepBtn!.click());
  const moveBtn = [...host.querySelectorAll("button")].find(b => /Move .* to Done/.test(b.textContent ?? ""));
  expect(moveBtn).toBeDefined();
  await act(async () => moveBtn!.click());
  await redraw();
  expect(host.textContent).toContain("Moved 1 thing to Done");
  expect(rows.find(r => r.id === "tidy1")!.putAway).not.toBeNull();
  expect(rows.find(r => r.id === "tidy2")!.putAway).toBeNull();

  // Undo restores tidy1.
  await act(async () => findButton("Undo")!.click());
  await redraw();
  expect(rows.find(r => r.id === "tidy1")!.putAway).toBeNull();

  // Open Done shelf, search, and Bring back.
  const doneLine = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Done, "));
  expect(doneLine).toBeDefined();
  await act(async () => doneLine!.click());
  expect(host.textContent).toContain("Nothing is deleted.");
  expect(host.textContent).toContain("2 new pictures since your yes");
  const bringBackBtn = host.querySelector<HTMLButtonElement>('button[aria-label="Bring back Studio lighting test"]');
  expect(bringBackBtn).not.toBeNull();
  await act(async () => bringBackBtn!.click());
  expect(rows.find(r => r.id === "light")!.putAway).toBeNull();
});

it("shows Put away on waiting items, Put away only on unasked items, new-since-yes banner, and chat-settled banner", async () => {
  const api = makeApi();
  // Waiting item: Looks good + Say what to change + quiet Put away (not "Done").
  await renderPanel(api, { selected: "cut3" });
  expect(findButton("Looks good")).toBeDefined();
  expect(findButton("Put away")).toBeDefined();

  // Unasked finished item: no Looks good, only Put away + quiet Write about this.
  await renderPanel(api, { selected: "light" });
  expect(findButton("Looks good")).toBeUndefined();
  expect(findButton("Put away")).toBeDefined();

  // Approved + put away item with 2 new pictures since yes.
  await renderPanel(api, { selected: "old1" });
  expect(host.textContent).toContain("2 new pictures since your yes");
  expect(findButton("Bring back")).toBeDefined();

  // Settled by chat answer.
  await renderPanel(api, { selected: "chat1" });
  expect(host.textContent).toContain("You answered in the chat");
  expect(host.textContent).toContain("Looks good — keep the soft glow.");
  expect(findButton("Bring back")).toBeDefined();
});

it("LiveSettings renders the Finished things leave Live by themselves switch, on by default", async () => {
  const saved: unknown[] = [];
  await act(async () => {
    root.render(<LiveSettings value={DEFAULT_LIVE_PREFERENCES} save={async v => { saved.push(v); }} browse={() => {}} />);
  });
  const toggle = host.querySelector<HTMLButtonElement>('button[aria-label="Finished things leave Live by themselves"]');
  expect(toggle).not.toBeNull();
  expect(toggle!.getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle!.click());
  expect(saved).toEqual([expect.objectContaining({ autoPutAway: false })]);
});

it("9 waiting and 2 more waiting on Done shows Waits for you 9 and 4 more, without Done items", async () => {
  rows = [
    ...Array.from({ length: 9 }, (_, i): Row => ({
      id: `w${i + 1}`, project: "trantor", title: `Waiting ${i + 1}`, by: "gemini:trantor",
      kind: "media", state: "done", group: "Pictures", mark: "waits", markAt: at(0, 10 + i),
      putAway: null, updatedAt: at(0, 10 + i),
    })),
    ...Array.from({ length: 2 }, (_, i): Row => ({
      id: `wd${i + 1}`, project: "trantor", title: `Waiting Done ${i + 1}`, by: "gemini:trantor",
      kind: "media", state: "done", group: "Pictures", mark: "waits", markAt: at(0, 1 + i),
      putAway: { by: "owner", at: at(0, 5 + i), reason: "put_away", detail: "" }, updatedAt: at(0, 5 + i),
    })),
  ];
  const api = makeApi();
  await renderPanel(api, { placement: "side" });

  const waitsSection = host.querySelector('[aria-label="Waits for you"]')!;
  expect(waitsSection.querySelector("h3")!.textContent).toBe("Waits for you 9");
  expect(waitsSection.querySelectorAll("li")).toHaveLength(5);
  const moreBtn = waitsSection.querySelector<HTMLButtonElement>(".live-all");
  expect(moreBtn).not.toBeNull();
  expect(moreBtn!.textContent?.trim()).toBe("4 more");
  expect(host.textContent).toContain("Done, 2");

  // Clicking "4 more" opens the full 9 waiting items, never including the 2 on Done.
  await act(async () => moreBtn!.click());
  expect(host.querySelector(".live-results h3")!.textContent).toBe("Waits for you 9");
  expect(host.querySelectorAll('[aria-label="Waits for you"] li')).toHaveLength(9);
  expect(host.textContent).not.toContain("Waiting Done 1");
});

it("uses hub counts and more links for 6 and 40 things across Waits, groups, Now and Done when hub sends only the first page", async () => {
  perPage = 6;
  donePageLimit = 6;
  rows = [
    ...Array.from({ length: 6 }, (_, i): Row => ({
      id: `run${i}`, project: "trantor", title: `Running ${i}`, by: "gemini:trantor",
      kind: "job", state: "running", group: "Other", mark: null, markAt: null,
      putAway: null, updatedAt: at(0, 50 + i),
    })),
    ...Array.from({ length: 6 }, (_, i): Row => ({
      id: `film${i}`, project: "trantor", title: `Film ${i}`, by: "gemini:trantor",
      kind: "media", state: "done", group: "Films", mark: null, markAt: null,
      putAway: null, updatedAt: at(0, 40 + i),
    })),
    ...Array.from({ length: 40 }, (_, i): Row => ({
      id: `wait${i}`, project: "trantor", title: `Wait ${i}`, by: "gemini:trantor",
      kind: "media", state: "done", group: "Pictures", mark: "waits", markAt: at(0, 20),
      putAway: null, updatedAt: at(0, 20) + i * 1000,
    })),
    ...Array.from({ length: 40 }, (_, i): Row => ({
      id: `done${i}`, project: "trantor", title: `Done ${i}`, by: "gemini:trantor",
      kind: "media", state: "done", group: "Pictures", mark: "waits", markAt: at(0, 5),
      putAway: { by: "owner", at: at(0, 6) + i * 1000, reason: "put_away", detail: "" }, updatedAt: at(0, 6) + i * 1000,
    })),
  ];
  const api = makeApi();
  await renderPanel(api, { placement: "side" });
  await act(async () => { await new Promise(r => setTimeout(r, 20)); });

  // Now has all 6 running items.
  expect(host.querySelectorAll('[aria-label="Now"] li')).toHaveLength(6);
  // Waits for you: 40 active (excluding the 40 waiting on Done), shows 5 + "35 more".
  const waitsSection = host.querySelector('[aria-label="Waits for you"]')!;
  expect(waitsSection.querySelector("h3")!.textContent).toBe("Waits for you 40");
  expect(waitsSection.querySelectorAll("li")).toHaveLength(5);
  expect(waitsSection.querySelector(".live-all")!.textContent?.trim()).toBe("35 more");
  // Pictures group: 40 active, side panel with 3 groups > 3 uses limit 3 -> 3 shown + "37 more" (or 5 + "35 more" when <= 2).
  const picsSection = host.querySelector('[aria-label="Pictures"]')!;
  expect(picsSection.querySelector("h3")!.textContent).toBe("Pictures 40");
  const picsShown = picsSection.querySelectorAll("li").length;
  expect(picsShown).toBeGreaterThanOrEqual(3);
  expect(picsSection.querySelector(".live-all")!.textContent?.trim()).toBe(`${40 - picsShown} more`);
  // Films group: 6 active -> shows limit + "(6 - shown) more".
  const filmsSection = host.querySelector('[aria-label="Films"]')!;
  expect(filmsSection.querySelector("h3")!.textContent).toBe("Films 6");
  const filmsShown = filmsSection.querySelectorAll("li").length;
  expect(filmsSection.querySelector(".live-all")!.textContent?.trim()).toBe(`${6 - filmsShown} more`);
  // Done footer shows true hub total 40 even though /live/done only sent the first 6 items.
  expect(host.textContent).toContain("Done, 40");
});

it("Looks good button sends plain title without any [live:id] tag", async () => {
  const api = makeApi();
  await renderPanel(api, { selected: "cut3" });
  const goodBtn = findButton("Looks good");
  expect(goodBtn).toBeDefined();
  await act(async () => goodBtn!.click());
  expect(sent).toEqual(["Looks good: Opening scene, cut 3"]);
});

it("Find 4: re-asked item shows waitReason and Looks good even if stale chatAnswer is present", async () => {
  rows.push({
    id: "ferry", project: "trantor", title: "Ferry poster", by: "gemini:trantor",
    kind: "media", state: "done", group: "Pictures", mark: "waits", markAt: at(1, 2),
    waitReason: "The sea is darker now, is that better?",
    chatAnswer: { text: "Looks good: Ferry poster", at: at(0, 55), by: "owner" },
    putAway: null, updatedAt: at(1, 2),
  });
  const api = makeApi();
  await renderPanel(api, { selected: "ferry" });
  expect(host.textContent).toContain("Asked again: The sea is darker now, is that better?");
  expect(findButton("Looks good")).toBeDefined();
  expect(host.textContent).not.toContain("You answered in the chat");
});

it("Find 3: Done shelf and Tidy up rows render thumbnails instead of grey icons", async () => {
  vi.stubGlobal("IntersectionObserver", class {
    private cb: (entries: { target: Element; isIntersecting: boolean }[]) => void;
    constructor(cb: (entries: { target: Element; isIntersecting: boolean }[]) => void) { this.cb = cb; }
    observe(target: Element) { this.cb([{ target, isIntersecting: true }]); }
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:thumb-test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  const api = makeApi();
  await renderPanel(api);

  // Open Done shelf: every Done row must render a loaded <img> thumbnail.
  const doneLine = [...host.querySelectorAll("button")].find(b => b.textContent?.includes("Done, "))!;
  await act(async () => doneLine.click());
  await act(async () => { await new Promise(r => setTimeout(r, 30)); });
  expect(host.querySelectorAll(".live-done-list .live-still img").length).toBeGreaterThanOrEqual(2);

  // Go back and open Tidy up: every Tidy up row must render a loaded <img> thumbnail.
  await act(async () => host.querySelector<HTMLButtonElement>(".live-back")!.click());
  await act(async () => findButton("Tidy up 2")!.click());
  await act(async () => { await new Promise(r => setTimeout(r, 30)); });
  expect(host.querySelectorAll(".live-tidy-view .live-still img").length).toBeGreaterThanOrEqual(2);
});

it("last-round polish: no em-dashes, newSincePutAway + Done dot clears once opened, waitReason in list row, Back returns to Done with title tooltip, Undo survives opening a thing", async () => {
  const longTitle = "Very long title that would otherwise wrap to nine lines inside a narrow side panel window on the Mac";
  rows = [
    { id: "reask", project: "trantor", title: "Harbor lighting", by: "gemini:trantor", kind: "media", state: "done", group: "Pictures", mark: "waits", markAt: at(0, 50), waitReason: "Warmer sky on the left edge, check contrast", putAway: null, updatedAt: at(0, 50) },
    { id: "manual", project: "trantor", title: longTitle, by: "gemini:trantor", kind: "media", state: "done", group: "Pictures", mark: null, markAt: null, newSincePutAway: 1, seen: false, putAway: { by: "owner", at: at(0, 30), reason: "put_away", detail: "" }, updatedAt: at(0, 45) },
    { id: "yes1", project: "trantor", title: "Approved hero", by: "gemini:trantor", kind: "media", state: "done", group: "Pictures", mark: "approved", markAt: at(0, 20), putAway: { by: "owner", at: at(0, 20), reason: "approved", detail: "" }, updatedAt: at(0, 20) },
    { id: "tidy1", project: "trantor", title: "Finished card item", by: "gemini:trantor", kind: "media", state: "done", group: "Screens", mark: null, markAt: null, tidyReason: "card_done", putAway: null, updatedAt: at(0, 15) },
  ];
  const api = makeApi();
  const redraw = await renderPanel(api);

  // 1. Waiting row shows the waitReason on one line with full title attribute.
  const rowReason = host.querySelector<HTMLElement>(".live-row-reason");
  expect(rowReason).not.toBeNull();
  expect(rowReason!.textContent).toBe("Warmer sky on the left edge, check contrast");
  expect(rowReason!.getAttribute("title")).toBe("Warmer sky on the left edge, check contrast");

  // 2. Closed Done, N line has the quiet dot while something in Done has an unseen new version.
  expect(host.querySelector(".live-done-line .live-done-dot")).not.toBeNull();

  // 3. Apply Tidy up -> Undo bar appears; open a thing and come back -> Undo bar is STILL there.
  await act(async () => findButton("Tidy up 1")!.click());
  const moveBtn = [...host.querySelectorAll("button")].find(b => /Move .* to Done/.test(b.textContent ?? ""))!;
  await act(async () => moveBtn.click());
  await redraw();
  expect(host.textContent).toContain("Moved 1 thing to Done");

  // Open reask thing (no em-dash in waiting hint either) and go back.
  const reaskRow = [...host.querySelectorAll<HTMLButtonElement>(".live-row")].find(b => b.textContent?.includes("Harbor lighting"))!;
  await act(async () => reaskRow.click());
  await redraw();
  expect(host.textContent).toContain("Asked again: Warmer sky on the left edge, check contrast");
  expect(host.textContent).not.toContain("—");
  const backFromThing = host.querySelector<HTMLButtonElement>(".live-back")!;
  await act(async () => backFromThing.click());
  await redraw();
  expect(host.textContent).toContain("Moved 1 thing to Done");
  expect(findButton("Undo")).toBeDefined();

  // 4. Open Done shelf: manually put-away row says "1 new version since you put it away", title has full tooltip.
  const doneLine = host.querySelector<HTMLButtonElement>(".live-done-line")!;
  await act(async () => doneLine.click());
  await redraw();
  expect(host.textContent).toContain("1 new version since you put it away");
  const doneTitle = host.querySelector<HTMLElement>(".live-done-row .live-row-text strong[title]")!;
  expect(doneTitle.getAttribute("title")).toBe(longTitle);

  // Open the manually put-away item from Done -> marks it seen, shows newSincePutAway banner & no em-dash; Back returns to Done!
  await act(async () => doneTitle.closest("button")!.click());
  await redraw();
  expect(host.textContent).toContain("1 new version since you put it away");
  expect(host.textContent).not.toContain("—");
  await act(async () => host.querySelector<HTMLButtonElement>(".live-back")!.click());
  await redraw();
  expect(host.querySelector(".live-shelf")).not.toBeNull();
  expect(host.textContent).toContain("Nothing is deleted.");

  // Open the approved item from Done -> "Done, you said yes" with no em-dash.
  const yesRow = [...host.querySelectorAll<HTMLButtonElement>(".live-done-row .live-row")].find(b => b.textContent?.includes("Approved hero"))!;
  await act(async () => yesRow.click());
  await redraw();
  expect(host.textContent).toContain("Done, you said yes");
  expect(host.textContent).not.toContain("—");

  // Return to Done, then back to Live -> the Done dot is now GONE because the new version was opened!
  await act(async () => host.querySelector<HTMLButtonElement>(".live-back")!.click());
  await redraw();
  await act(async () => host.querySelector<HTMLButtonElement>(".live-back")!.click());
  await redraw();
  expect(host.querySelector(".live-done-line .live-done-dot")).toBeNull();
});

it("waiting item while still running or stopped still shows Looks good and Put away", async () => {
  rows = [
    { id: "van-back", project: "trantor", title: "Van back", by: "gemini:trantor", kind: "media", state: "running", group: "Pictures", mark: "waits", markAt: at(0, 50), putAway: null, updatedAt: at(0, 50) },
    { id: "van-roof", project: "trantor", title: "Van roof", by: "gemini:trantor", kind: "media", state: "stopped", group: "Pictures", mark: "waits", markAt: at(0, 48), putAway: null, updatedAt: at(0, 48) },
  ];
  const api = makeApi();
  await renderPanel(api);
  // Both waiting rows (running and stopped) offer Put away on the list row.
  expect(host.querySelector('button[aria-label="Put away Van back"]')).not.toBeNull();
  expect(host.querySelector('button[aria-label="Put away Van roof"]')).not.toBeNull();

  // Detail view for running waiting item has BOTH Looks good and Put away.
  await renderPanel(api, { selected: "van-back" });
  expect(findButton("Looks good")).toBeDefined();
  expect(findButton("Put away")).toBeDefined();

  // Detail view for stopped waiting item has BOTH Looks good and Put away.
  await renderPanel(api, { selected: "van-roof" });
  expect(findButton("Looks good")).toBeDefined();
  expect(findButton("Put away")).toBeDefined();
});
