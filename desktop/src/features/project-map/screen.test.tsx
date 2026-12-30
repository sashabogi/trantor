// @vitest-environment happy-dom
// #19034: the rest of the Graph tab. Stories, what changed, search, a question into the chat, and the page before a map.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import shop from "../../../../test/fixtures/project-map.json";
import { createMapApi, type MapApi, type MapStatus } from "./api";
import { GraphScreen } from "./GraphScreen";
import { resetMapViewStates } from "./mapViewState";
import type { ProjectMap } from "./model";
import { MAKING_MS } from "./useProjectMap";

// SAFETY: the fixture is the engine's own file of this schema; JSON imports only widen its literal kinds to string.
const map = shop as ProjectMap;
const NONE: MapStatus = { state: "none", map: null, estimate: { files: 2920, tokens: 1_480_000, with: "codex", plan: "ChatGPT plan (Codex)" }, progress: null, behind: null, error: null, here: true };
const READY: MapStatus = { ...NONE, state: "ready", map, estimate: null };
let host: HTMLDivElement, root: Root, said: string[];
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.createElement("div"); document.body.append(host); root = createRoot(host); said = []; });
afterEach(() => { act(() => root.unmount()); host.remove(); resetMapViewStates(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const fake = (answer: () => Promise<MapStatus>): MapApi => ({ show: answer, make: async (p, namer) => { said.push(["make", p, namer].filter(Boolean).join(" ")); }, update: async p => { said.push(`update ${p}`); } });
const show = (api: MapApi) => act(async () => { root.render(<GraphScreen base="http://hub" project="example-shop" api={api} openFile={p => said.push(`file ${p}`)} openCommit={s => said.push(`commit ${s}`)} ask={t => said.push(`ask ${t}`)} />); });
const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(text) || b.getAttribute("aria-label") === text);
const click = (text: string) => act(async () => { const b = button(text); if (!b) throw new Error(`no button ${text}`); b.click(); });
const type = (label: string, text: string) => act(async () => {
  const input = host.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
  input?.dispatchEvent(new Event("input", { bubbles: true }));
});
const panel = () => host.querySelector("aside")?.textContent ?? "";
const marked = (what: string) => [...host.querySelectorAll<HTMLElement>(`[data-part][data-look="${what}"]`)].map(c => c.dataset.part).sort();

describe("what happens when", () => {
  it("walks a story step by step with its two parts lit, next and back, and from the keyboard", async () => {
    await show(fake(async () => READY)); await click("What happens when"); await click("Placing an order");
    expect(panel()).toContain("Step 1 of 4"); expect(panel()).toContain("From The shop page to The order server");
    expect(marked("marked")).toEqual(["app", "server"]);
    await click("Next");
    expect(panel()).toContain("Step 2 of 4"); expect(marked("marked")).toEqual(["server"]);
    await click("Back"); expect(panel()).toContain("Step 1 of 4");
    await act(async () => { host.querySelector("aside")?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
    expect(panel()).toContain("Step 2 of 4");
    await act(async () => { host.querySelector("aside")?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(panel()).toContain("Refreshing the prices");
  });
  it("says so when no story could be found out", async () => {
    await show(fake(async () => ({ ...READY, map: { ...map, flows: [] } }))); await click("What happens when");
    expect(panel()).toContain("No step by step story could be found out");
  });
});

describe("what changed", () => {
  it("tells it in plain words, marks the touched parts, and a click shows the commits and the files", async () => {
    await show(fake(async () => READY)); await click("What changed");
    expect(panel()).toContain(map.recent[0].text); expect(marked("marked")).toEqual(["app", "server"]);
    expect(panel()).not.toContain("2222222");
    await click("Sold-out treats"); await click("Commit 2222222"); await click("The order book");
    expect(said).toEqual(["commit 2222222", "file server/orders.mjs"]);
  });
});

describe("search and ask", () => {
  it("finds parts by name and purpose and files by path; a found part is picked where it lies", async () => {
    await show(fake(async () => READY)); await type("Find a part or a file", "stock");
    expect(panel()).toContain("The stock room"); expect(panel()).toContain("server/stock/src/lib.rs");
    await click("The stock room");
    expect(host.querySelector("h2")?.textContent).toBe("The order server");
    expect(host.querySelector('[data-part="warehouse"]')?.getAttribute("aria-pressed")).toBe("true");
    await type("Find a part or a file", "submarine"); expect(panel()).toContain("Nothing on the map has “submarine”");
  });
  it("sends the question to the project's chat with the picked part named", async () => {
    await show(fake(async () => READY));
    await act(async () => { host.querySelector<HTMLElement>('[data-part="server"]')?.click(); });
    expect(button("Ask in the chat")?.disabled).toBe(true);
    await type("Ask about The order server", "Where are orders saved?");
    await act(async () => { host.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/^ask About the part "The order server" on the project map \(server\/index\.mjs, .*\): Where are orders saved\?$/);
  });
});

describe("before there is a map, and when it is old", () => {
  it("says what a map does and what it takes, has one button, and shows how far it is until the map is there", async () => {
    vi.useFakeTimers();
    let answer = NONE;
    await show(fake(async () => answer));
    for (const text of ["example-shop has no map yet", "2,920 files", "about 1.5 million tokens of your ChatGPT plan (Codex)"]) expect(host.textContent).toContain(text);
    expect(host.querySelectorAll("button")).toHaveLength(1);
    answer = { ...NONE, state: "making", progress: { done: 40, total: 2920, startedAt: "" } };
    await click("Make the map");
    expect(said).toEqual(["make example-shop"]); expect(host.textContent).toContain("Reading file 41 of 2,920");
    answer = READY;
    await act(async () => { await vi.advanceTimersByTimeAsync(MAKING_MS); });
    expect(host.querySelector('[data-part="server"]')).not.toBeNull();
  });
  it("lets a person name the plan when none is set, and starts with that one", async () => {
    await show(fake(async () => ({ ...NONE, estimate: { files: 3, tokens: 0, with: null, plan: null } })));
    expect(host.textContent).toContain("3 files once. That takes less than a thousand tokens of your ChatGPT plan (Codex)");
    const select = host.querySelector("select");
    await act(async () => { if (select) { select.value = "kimi"; select.dispatchEvent(new Event("change", { bubbles: true })); } });
    expect(host.textContent).toContain("tokens of your Kimi Code plan");
    await click("Make the map"); expect(said).toEqual(["make example-shop kimi"]);
  });
  it("says so when a run never starts, instead of waiting for ever", async () => {
    vi.useFakeTimers();
    await show(fake(async () => NONE)); await click("Make the map");
    expect(host.textContent).toContain("is being made");
    for (let i = 0; i < 6; i++) await act(async () => { await vi.advanceTimersByTimeAsync(MAKING_MS); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("It did not start. Try again.");
    expect(button("Make the map")).toBeDefined();
  });
  it("asks the engine once at a time, also when an answer takes longer than the pause", async () => {
    vi.useFakeTimers();
    let open = 0, most = 0;
    const slow = async (): Promise<MapStatus> => { most = Math.max(most, ++open); await new Promise(r => setTimeout(r, MAKING_MS * 4)); open--; return { ...NONE, state: "making" }; };
    await show(fake(slow));
    for (let i = 0; i < 12; i++) await act(async () => { await vi.advanceTimersByTimeAsync(MAKING_MS); });
    expect(most).toBe(1);
  });
  it("names why a run stopped and goes on with it", async () => {
    await show(fake(async () => ({ ...NONE, error: "The Codex plan is used up until 3 PM." })));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("used up until 3 PM");
    await click("Go on making the map"); expect(said).toEqual(["make example-shop"]);
  });
  it("offers no button where the project is not", async () => {
    await show(fake(async () => ({ ...NONE, here: false })));
    expect(host.textContent).toContain("isn't on this Mac"); expect(host.querySelectorAll("button")).toHaveLength(0);
  });
  it("says since when a map is old and updates it, with the old one in sight meanwhile", async () => {
    let answer: MapStatus = { ...READY, behind: { commits: 12, files: 30 } };
    await show(fake(async () => answer));
    expect(host.querySelector(".pmap-age")?.textContent).toMatch(/Map from Dec \d+, .*12 commits ago/);
    answer = { ...answer, state: "making", progress: { done: 1, total: 30, startedAt: "" } };
    await click("Update");
    expect(said).toEqual(["update example-shop"]); expect(host.textContent).toContain("Updating file 2 of 30");
    expect(host.querySelector('[data-part="server"]')).not.toBeNull();
  });
  it("says what is wrong when nothing could be read, and tries again", async () => {
    let tries = 0;
    await show(fake(async () => { if (++tries === 1) throw new Error("The project's folder is gone."); return READY; }));
    expect(host.textContent).toContain("The map could not be read"); expect(host.textContent).toContain("The project's folder is gone.");
    await act(async () => { host.querySelector("button")?.click(); });
    expect(host.querySelector('[data-part="server"]')).not.toBeNull();
  });
});

describe("the way to the engine", () => {
  type Call = { args: string[]; project: string };
  it("reads, makes and updates through the command line, in the project's own folder", async () => {
    const calls: Call[] = [];
    mockIPC((_, args) => {
      // SAFETY: the bridge under test always sends these two fields.
      calls.push(args as Call);
      return JSON.stringify(calls.length === 1 ? { state: "ready", map } : { started: true });
    });
    const api = createMapApi("http://hub");
    expect((await api.show("example-shop")).map?.parts).toHaveLength(map.parts.length);
    await api.make("example-shop"); await api.update("example-shop");
    expect(calls.map(c => c.args.join(" "))).toEqual(["map show --json", "map make --yes --background --json", "map update --yes --background --json"]);
    expect(calls.every(c => c.project === "example-shop")).toBe(true);
  });
  it("leaves out an estimate that is not whole", async () => {
    let estimate: Partial<NonNullable<MapStatus["estimate"]>> = { files: 9 };
    mockIPC(() => JSON.stringify({ state: "none", map: null, estimate }));
    expect((await createMapApi("http://hub").show("example-shop")).estimate).toBeNull();
    estimate = { files: 9, tokens: 4000, with: null, plan: null };
    expect((await createMapApi("http://hub").show("example-shop")).estimate).toEqual(estimate);
  });
  it("saves the plan somebody chose for this project before it starts", async () => {
    const ran: string[] = [];
    mockIPC((command, args) => {
      // SAFETY: both commands under test send their words as "args".
      ran.push([command, ...(args as Call).args].join(" ")); return "{}";
    });
    await createMapApi("http://hub").make("example-shop", "kimi");
    expect(ran).toEqual(['config_command --json -- set projects.example-shop.map.namer "kimi"', "workspace_cli map make --yes --background --json"]);
  });
  it("shows the hub's copy for a project that lives on another machine", async () => {
    mockIPC(command => { if (command === "workspace_cli") throw new Error("No local checkout for example-shop"); return { status: 200, body: JSON.stringify(map) }; });
    expect(await createMapApi("http://hub").show("example-shop")).toMatchObject({ here: false, state: "ready", map: { project: "example-shop" } });
  });
  it("tells a map it does not know apart from a missing one", async () => {
    mockIPC(() => JSON.stringify({ state: "ready", map: { ...map, schema: "trantor/project-map@9" } }));
    await expect(createMapApi("http://hub").show("example-shop")).rejects.toThrow("newer Trantor");
  });
});
