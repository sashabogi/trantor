import { fitLiveWidth } from "./useLiveWidth";
import { revealLive, useLiveSigns } from "./LiveSigns";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { HubClient } from "../../shared/api/client";
import { WorkspaceScreen } from "../../v2/screens/Workspace";
import { DEFAULT_PANES, WorkspacePanesContext } from "../../v2/screens/Workspace/panes";
import { EMPTY_BROWSER_STATE } from "../../v2/screens/Workspace/browserModel";
import { setOpenIntent } from "../../v2/shell/openIntent";
import { resetOpenTabs } from "../../v2/screens/Code/useTabs";
import { sessionFaceKey } from "../../v2/screens/Workspace/chatColumnState";
import { MODE_KEY } from "../../v2/shell/shellMode";
import { LiveChatSign } from "./LiveChatSign";
import { readSideArea } from "./sideArea";
import type { LiveItem } from "./model";
// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const make = (id: string, project = "alpha"): LiveItem => ({ id, project, title: `Clay ${id}`, by: "seat-1", machine: "worker", place: "on a rented machine", kind: "model", state: "running", step: "Shaping", stepNumber: 1, stepTotal: 3, progress: .2, startedAt: Date.now(), updatedAt: Date.now(), endedAt: null, costText: "In your plan", leftText: "", note: "", problem: null, offers: [], savedIn: "", url: "", log: [], entries: [], rev: 1 });
let rows: LiveItem[], paths: string[], browser: string[], old: boolean, library: boolean, root: Root, host: HTMLDivElement;
const reply = (path: string, input?: string | null) => {
  paths.push(path);
  const url = new URL(path, "http://hub.test");
  if (path.startsWith("/live") && old || !library && /^\/live\/(library|item)/.test(path)) return { status: 404, body: "" };
  let body;
  if (url.pathname === "/live/settings") body = { enabled: true, keepDays: 30, phone: true };
  else if (url.pathname === "/live/seen") {
    const seen = JSON.parse(input || '{}');
    rows = rows.map(row => row.project === seen.project && row.id === seen.id && row.rev === seen.rev ? { ...row, seen: true } : row);
    body = { ok: true, seen: true };
  }
  else if (url.pathname === "/live/library") body = { items: rows.map(row => ({ ...row, group: "Films", versions: 2, files: 2, current: null })), page: 1, pages: 1, total: rows.length, counts: { groups: { Films: rows.length }, marks: {} } };
  else if (url.pathname === "/live/item") body = { item: rows.find(row => row.id === url.searchParams.get("id")) };
  else if (url.pathname === "/live/file") body = { data: btoa("film"), offset: 0, size: 4, sha256: url.searchParams.get("entry") };
  else if (url.pathname === "/live") body = { items: rows.filter(i => i.project === url.searchParams.get("project")) };
  else if (url.pathname === "/peers") body = { peers: ["alpha", "beta"].map(project => ({ project, session: `studio-mac:${project}`, online: true, lastSeen: Date.now(), kind: "human" })) };
  else body = { peers: [], tasks: [], holds: [], entries: [], messages: [], items: [], prompts: [] };
  return { status: 200, body: JSON.stringify(body) };
};
let client: HubClient;
const panels = { ...DEFAULT_PANES, TerminalPane: () => <div>Terminal fixture</div>, RightPanel: ({ project }: { project: string }) => <div data-v2-chat><p>Project chat</p><LiveChatSign project={project} /><textarea aria-label="Message" defaultValue="My unsent words" /></div>, FileEditor: () => <div>Open document fixture</div> };
function SignProbe() { const signs = useLiveSigns(client); return <span data-live-sign-alpha>{signs.alpha}</span>; }
const show = (project = "alpha") => act(async () => { root.render(<WorkspacePanesContext.Provider value={panels}><SignProbe /><WorkspaceScreen client={client} project={project} onNavigate={() => {}} /></WorkspacePanesContext.Provider>); });
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); });
const click = (label: string) => act(async () => { const b = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`); expect(b, label).not.toBeNull(); b?.click(); });
const button = (text: string) => [...host.querySelectorAll<HTMLButtonElement>(".live-toolbar button")].find(b => b.textContent === text)!;
async function update(item: LiveItem) {
  rows = [item];
  await act(async () => { await emit("hub-event", JSON.stringify({ type: "live.updated", project: item.project, id: item.id, state: item.state, rev: item.rev })); });
  await settle();
}
beforeEach(() => {
  rows = []; paths = []; browser = []; old = false; library = false; localStorage.clear();
  localStorage.setItem("trantor.v2.workspace.filesOpen", "false");
  localStorage.setItem("trantor.v2.workspace.findServers", "false");
  mockIPC((cmd, payload) => {
    // SAFETY: native boundary fixture dispatches the documented IPC object arguments.
    const args = payload as { path?: string; project?: string; args?: string[]; body?: string | null };
    if (cmd.startsWith("browser_")) browser.push(cmd);
    if (cmd === "hub_request") return reply(args.path!, args.body);
    if (cmd === "config_command") return JSON.stringify({ value: args.args?.some(arg => arg.endsWith(".sites")) ? { sites: [] } : "self" });
    if (cmd === "browser_state") return { ...EMPTY_BROWSER_STATE, project: args.project };
    if (cmd === "herdr_seats") return JSON.stringify(["alpha", "beta"].map(project => ({ project, agent: "orch", surface: `surface-${project}`, kind: "orch", status: "idle" })));
    if (cmd === "identity_name") return "operator";
    if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", commit: true, push: false } });
    if (cmd === "git_panel") return JSON.stringify({ branch: "main", status: [], counts: [], log: [] });
    if (cmd === "workspace_cli") return JSON.stringify({ agents: [], balances: [] });
    if (cmd === "read_file") return JSON.stringify({ path: "README.md", text: "A saved file", binary: false });
    return null;
  }, { shouldMockEvents: true });
  client = new HubClient("http://hub.test", async args => reply(args.path));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); resetOpenTabs(); vi.restoreAllMocks(); });
it("opens the real workspace once with chat focus intact, switches Browser and restores each project", async () => {
  await show(); await settle(); const input = host.querySelector<HTMLTextAreaElement>("textarea")!; input.focus();
  await update(make("one")); expect(host.querySelector('section[aria-label="Live"]')).not.toBeNull();
  expect(document.activeElement).toBe(input); expect(input.value).toBe("My unsent words");
  await act(async () => host.querySelector('[aria-label="Live width"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })));
  expect(readSideArea("alpha").width).toBe(720);
  expect(host.querySelector('[data-v2-chat] .live-sign')?.textContent).toContain("Clay one");
  await act(async () => button("Wide").click()); expect(readSideArea("alpha").placement).toBe("wide");
  await act(async () => button("Browser").click()); await settle();
  expect(host.querySelectorAll('[aria-label="Side area"]')).toHaveLength(1);
  expect(host.querySelector('[aria-label="Browser placement"]')).toBeNull();
  expect(readSideArea("alpha")).toMatchObject({ view: "browser", placement: "wide", open: true });
  // The browser's width is its own, Live's drag must not touch it.
  expect(localStorage.getItem("trantor.v2.layout.v1.orchestrator.alpha.preview")).toBeNull();
  await show("beta"); await settle(); expect(host.querySelector('section[aria-label="Live"]')).toBeNull();
  await show(); await settle(); expect(host.querySelector('[data-workspace]')?.getAttribute("data-browser-mode")).toBe("wide");
  await act(async () => root.unmount()); root = createRoot(host); await show(); await settle();
  expect(readSideArea("alpha")).toMatchObject({ view: "browser", placement: "wide", width: 720, open: true });
  await act(async () => button("Live").click()); await settle(); await click("Close Live");
  await update({ ...make("one"), rev: 2 }); expect(host.querySelector('section[aria-label="Live"]')).toBeNull();
  await update(make("two")); expect(host.querySelector('section[aria-label="Live"]')).not.toBeNull();
  await update({ ...make("two"), state: "done", rev: 2 }); expect(host.textContent).toContain("Looks good");
});
it("does not open for another project or over an open document, and stops reads while hidden", async () => {
  await show(); await settle(); await update(make("remote", "beta")); expect(host.querySelector('section[aria-label="Live"]')).toBeNull();
  await act(async () => setOpenIntent("alpha", { kind: "file", path: "README.md" })); await settle();
  await update(make("local")); expect(host.querySelector('section[aria-label="Live"]')).toBeNull();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
  await act(async () => document.dispatchEvent(new Event("visibilitychange"))); const before = paths.filter(p => p.startsWith("/live")).length;
  await update(make("hidden")); expect(paths.filter(p => p.startsWith("/live"))).toHaveLength(before);
});
it("an older hub has no Live button or switch", async () => {
  old = true; await show(); await settle(); expect(host.querySelector('button[aria-label="Live"]')).toBeNull();
});

it("does not cover an open review", async () => {
  await show(); await settle();
  await act(async () => setOpenIntent("alpha", { kind: "change", path: "README.md" })); await settle();
  await update(make("review")); expect(host.querySelector('section[aria-label="Live"]')).toBeNull();
  expect(readSideArea("alpha").seen).toContain("review");
});

it("restores a stopped sign from project facts even when /live/all omits stopped items", async () => {
  rows = [{ ...make("saved"), state: "stopped" }];
  await show(); await settle();
  expect(host.querySelector("[data-live-sign-alpha]")?.textContent).toBe("stopped");
  await update({ ...make("saved"), state: "done", rev: 2 });
  expect(host.querySelector("[data-live-sign-alpha]")?.textContent).toBe("done");
});
it("leaves the chat its minimum width beside Live, whatever width was wished for", () => {
  const files = { placement: "open" as const, width: 240 };
  expect(fitLiveWidth(700, 960, files)).toBe(336);
  expect(fitLiveWidth(700, 1800, files)).toBe(700);
  expect(fitLiveWidth(700, 960, { placement: "rail", width: 240 })).toBe(536);
  expect(fitLiveWidth(700, 500, files)).toBe(320);
});
const card = () => host.querySelector<HTMLButtonElement>("[data-v2-chat] .live-sign");
it("closes the card above the message box for good, and only a new item brings one back", async () => {
  await show(); await settle(); await update(make("one")); await click("Close Live");
  expect(card()?.textContent).toContain("Watch");
  await click("Close Clay one"); expect(card()).toBeNull();
  await update({ ...make("one"), state: "done", rev: 2 }); expect(card()).toBeNull();
  await act(async () => root.unmount()); root = createRoot(host); await show(); await settle(); expect(card()).toBeNull();
  rows = [make("two"), { ...make("one"), state: "done", rev: 2 }];
  await act(async () => { await emit("hub-event", JSON.stringify({ type: "live.updated", project: "alpha", id: "two", state: "running", rev: 1 })); }); await settle();
  expect(card()?.textContent).toContain("Clay two");
  await click("Close Live"); await click("Close Clay two"); expect(card()).toBeNull();
});
it("a finished item says Look, and its card goes once it was looked at", async () => {
  rows = [{ ...make("old"), state: "done" }];
  await show(); await settle(); expect(card()?.textContent).toContain("Look"); expect(card()?.textContent).toContain("Finished");
  await act(async () => card()?.click()); await settle();
  expect(host.querySelector('section[aria-label="Live"]')?.textContent).toContain("Clay old"); expect(card()).toBeNull();
  await click("Close Live"); expect(card()).toBeNull();
});
/** macOS says so when another window lies over the whole of Trantor. */
const cover = async (covered: boolean) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(covered ? "hidden" : "visible"); vi.spyOn(document, "hidden", "get").mockReturnValue(covered);
  await act(async () => document.dispatchEvent(new Event("visibilitychange"))); await settle();
};
const live = () => host.querySelector<HTMLElement>('section[aria-label="Live"]')!;
const say = (name: string) => act(async () => { const found = [...live().querySelectorAll("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name); expect(found, name).toBeDefined(); found!.click(); });
const reads = () => paths.filter(p => /^\/live(\?|\/library|\/item|\/file|\/all)/.test(p));
const films = (): LiveItem => ({ ...make("storm"), kind: "media", state: "done", seen: true, entries: [1, 2].map(n => ({ id: `film-${n}`, type: "film", title: `Film ${n}`, name: "a.mp4", mime: "video/mp4", size: 4, sha256: `film-${n}`, poster: null, at: n, madeAt: n, role: "version", version: n })) });
it("another window over Trantor leaves the search, the comparison and the film's time as they were, and reads nothing", async () => {
  library = true; rows = [films(), { ...make("calm"), state: "done", seen: true }]; await show(); await settle(); await click("Live"); await settle();
  const input = live().querySelector<HTMLInputElement>('input[aria-label="Find in alpha"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Clay"); input.dispatchEvent(new Event("input", { bubbles: true })); await new Promise(done => setTimeout(done, 300)); });
  await act(async () => live().querySelector<HTMLButtonElement>(".live-library-body li button")!.click()); await settle();
  await say("Compare version 1 with version 2"); await settle();
  const pair = [...live().querySelectorAll("video")]; expect(pair).toHaveLength(2);
  for (const film of pair) { Object.defineProperty(film, "duration", { value: 9 }); film.currentTime = 3; }
  await act(async () => { pair[0].dispatchEvent(new Event("loadedmetadata")); }); await say("Play"); expect(pair.map(film => film.paused)).toEqual([false, false]);
  await cover(true); const before = reads().length;
  expect([...live().querySelectorAll("video")]).toEqual(pair); expect(pair.map(film => film.paused)).toEqual([true, true]);
  await update({ ...rows[0], rev: 2 }); expect(reads()).toHaveLength(before);
  await cover(false); expect(live().textContent).toContain("Two versions side by side");
  expect([...live().querySelectorAll("video")]).toEqual(pair); expect(pair.map(film => [film.currentTime, film.paused])).toEqual([[3, true], [3, true]]);
  expect(live().querySelector(".live-playbar")!.textContent).toContain("0:03"); expect(live().querySelector('[aria-label="Play"]')).not.toBeNull();
  await say("Clay storm"); await say("Everything in alpha"); expect(live().querySelector<HTMLInputElement>('input[aria-label="Find in alpha"]')!.value).toBe("Clay");
});
it("back in sight the library asks for the news once, and stays where it was scrolled to", async () => {
  library = true; rows = [films()]; await show(); await settle(); await click("Live"); await settle();
  const body = live().querySelector(".live-library-body")!; body.scrollTop = 40;
  await cover(true); const before = reads().length; await new Promise(done => setTimeout(done, 1_600)); expect(reads()).toHaveLength(before);
  await cover(false); await act(async () => { await new Promise(done => setTimeout(done, 1_700)); });
  const news = reads().slice(before).filter(p => !p.startsWith("/live/all"));
  expect(news.map(p => p.split("?")[0]).sort()).toEqual(["/live", "/live/library"]); expect(live().querySelector(".live-library-body")).toBe(body); expect(body.scrollTop).toBe(40);
});
it("a page stays in its place while another window covers Trantor", async () => {
  library = true; rows = [{ ...make("site"), kind: "page", state: "done", seen: true, url: "http://localhost:4000/" }]; await show(); await settle(); await click("Live"); await settle();
  await act(async () => live().querySelector<HTMLButtonElement>(".live-library-body li button")!.click()); await settle();
  const region = live().querySelector('[data-testid="browser-region"]'); expect(region).not.toBeNull(); browser.length = 0;
  await cover(true); await cover(false); expect(live().querySelector('[data-testid="browser-region"]')).toBe(region);
  expect(browser.filter(cmd => cmd !== "browser_state" && cmd !== "browser_set_rect")).toEqual([]);
});
const openFile = async () => { await act(async () => setOpenIntent("alpha", { kind: "file", path: "README.md" })); await settle(); };
const documents = () => host.querySelector<HTMLElement>('[data-slot="documents"]')!;
const tabs = () => [...host.querySelectorAll<HTMLElement>('[data-center-tabs] [role="tab"]')];
/** Live is there once, and the document waits behind it with its tab in reach. */
const inFront = () => {
  expect(host.querySelectorAll('section[aria-label="Live"]')).toHaveLength(1);
  expect(documents().inert).toBe(true); expect(documents().textContent).toContain("Open document fixture");
  expect(tabs().some(tab => tab.textContent?.includes("README.md"))).toBe(true);
};
const rail = async (id?: string) => { await act(async () => revealLive("alpha", id)); await settle(); };
it.each([
  ["the eye in the rail", () => rail()], ["a thing in its list", () => rail("storm")],
  ["the eye beside the Terminal", () => rail()],
  ["the button over the chat", () => click("Live")], ["the card in the chat", () => act(async () => card()!.click())],
])("comes before an open document at a press on %s, and gives it back", async (way, press) => {
  const terminal = way === "the eye beside the Terminal";
  if (terminal) localStorage.setItem(sessionFaceKey("alpha"), "terminal");
  rows = [{ ...films(), seen: way !== "the card in the chat" }]; await show(); await settle(); await openFile();
  expect(live()).toBeNull(); expect(documents().inert).toBe(false); expect(host.querySelector<HTMLElement>("[data-v2-chat]")!.parentElement!.inert).toBe(terminal);
  await press(); await settle(); inFront();
  if (way === "a thing in its list") expect(live().textContent).toContain("Clay storm");
  await act(async () => tabs().find(tab => tab.textContent?.includes("README.md"))!.click()); await settle();
  expect(live()).toBeNull(); expect(documents().inert).toBe(false);
  await rail(); inFront(); await click("Close Live"); expect(live()).toBeNull(); expect(documents().inert).toBe(false);
});
it("comes before an open document from the Board, where no Workspace is there to hear the press", async () => {
  rows = [films()]; await show(); await settle(); await openFile();
  await act(async () => root.render(<p>Board</p>)); await rail("storm"); await show(); await settle(); inFront();
  // The press counts once: later the document is in front again.
  await act(async () => root.render(<p>Board</p>)); await show(); await settle(); expect(live()).toBeNull(); expect(documents().inert).toBe(false);
});
it("comes before an open document with the browser open or put aside, which doesn't come back over it", async () => {
  rows = [films()]; await show(); await settle(); await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "l", metaKey: true })); }); await settle();
  const mode = () => host.querySelector("[data-workspace]")?.getAttribute("data-browser-mode");
  expect(mode()).toBe("side"); await openFile(); expect(mode()).toBe("closed");
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "l", metaKey: true })); }); await settle(); expect(mode()).toBe("side");
  await rail(); inFront(); expect(mode()).toBe("closed");
  await click("Close README.md"); await settle(); expect(live()).not.toBeNull(); expect(mode()).toBe("closed");
});
it("comes before an open review too, and before the Developer layout's centre", async () => {
  rows = [films()]; await show(); await settle();
  await act(async () => setOpenIntent("alpha", { kind: "change", path: "README.md" })); await settle(); expect(live()).toBeNull();
  await rail(); expect(live()).not.toBeNull(); await click("Close Live");
  await act(async () => root.unmount()); resetOpenTabs(); root = createRoot(host); localStorage.setItem(MODE_KEY, "developer");
  await show(); await settle(); expect(host.querySelector("[data-workspace]")?.getAttribute("data-layout")).toBe("developer");
  await rail(); expect(host.querySelectorAll('section[aria-label="Live"]')).toHaveLength(1);
});
it("opens the project's whole finished list from the eye's more button, not the grouped overview (#19103)", async () => {
  library = true;
  rows = Array.from({ length: 30 }, (_, i) => ({ ...make(`poster-${i + 1}`), kind: "media" as const, state: "done" as const, endedAt: Date.now() - i * 60_000 }));
  await show(); await settle();
  await act(async () => revealLive("alpha", undefined, true)); await settle();
  expect(live().querySelectorAll(".live-library-body li")).toHaveLength(30);
  expect(live().querySelector(".live-all")).toBeNull();
  await say("Everything in alpha"); await settle();
  // The home is a summary again: the one list shows its first twelve with Show more, no group "more" links.
  expect(live().querySelectorAll(".live-library-body li")).toHaveLength(12);
  expect(live().querySelector('[aria-label^="Show more"]')).not.toBeNull();
  expect([...live().querySelectorAll("button")].some(b => /more in /.test(b.getAttribute("aria-label") ?? ""))).toBe(false);
  await act(async () => revealLive("alpha", undefined, true)); await settle();
  expect(live().querySelectorAll(".live-library-body li")).toHaveLength(30);
});
it.each(["developer", "mixed"] as const)("in %s layout at 1024 x 680 gives Live at least 320px above the bottom panel (#19103)", async mode => {
  rows = [films()];
  localStorage.setItem(MODE_KEY, mode);
  localStorage.setItem("trantor.v2.bottomPanel.open", "true");
  // SAFETY: BottomPanel reads only height from getBoundingClientRect in this layout check.
  const box = (height: number, width: number) => ({ height, width } as DOMRect);
  const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.getAttribute("data-region") === "center") return box(558, 372);
    if (this.hasAttribute("data-center-tabs")) return box(36, 372);
    return box(0, 0);
  });
  try {
    await show(); await settle();
    const bottomHeight = () => Number(host.querySelector('[aria-label="Resize bottom panel"]')?.getAttribute("aria-valuenow"));
    expect(bottomHeight()).toBe(220);
    await rail("storm");
    expect(558 - 6 - bottomHeight() - 36).toBeGreaterThanOrEqual(320);
    await click("Close Live"); await settle();
    expect(bottomHeight()).toBe(220);
  } finally { rect.mockRestore(); }
});
