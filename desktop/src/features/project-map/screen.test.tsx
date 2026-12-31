// @vitest-environment happy-dom
// #19034: the rest of the Graph tab. Stories, what changed, search, a question into the chat, and the page before a map.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import shop from "../../../../test/fixtures/project-map.json";
import { createMachineLogins, HERE, type MachineLogins } from "../machines/loginStore";
import { createMapApi, type MapApi, type MapStatus } from "./api";
import { GraphScreen } from "./GraphScreen";
import { resetMapViewStates } from "./mapViewState";
import type { ProjectMap } from "./model";
import { MAKING_MS } from "./useProjectMap";

// SAFETY: the fixture is the engine's own file of this schema; JSON imports only widen its literal kinds to string.
const map = shop as ProjectMap;
const NONE: MapStatus = { state: "none", map: null, estimate: { files: 2920, tokens: 1_480_000, with: "codex", plan: "ChatGPT plan (Codex)" }, progress: null, behind: null, error: null, here: true };
const READY: MapStatus = { ...NONE, state: "ready", map, estimate: null };
let host: HTMLDivElement, root: Root, said: string[], logins: MachineLogins, exit: (code: number | null) => void;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.createElement("div"); document.body.append(host); root = createRoot(host); said = [];
  logins = createMachineLogins({ open: async (machine, agent, _bytes, ended) => { said.push(`sign in ${machine === HERE ? "here" : machine} ${agent}`); exit = ended; return { sub: 1, leave: () => {}, stop: async () => {} }; }, check: async (_machine, _agent, ended) => ended === 0 }); });
afterEach(async () => { for (const agent of ["claude", "codex", "kimi"] as const) await logins.cancel(HERE, agent);
  act(() => root.unmount()); host.remove(); resetMapViewStates(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });
const fake = (answer: () => Promise<MapStatus>): MapApi => ({ show: answer, make: async (p, namer) => { said.push(["make", p, namer].filter(Boolean).join(" ")); }, update: async (p, namer) => { said.push(["update", p, namer].filter(Boolean).join(" ")); } });
const show = (api: MapApi) => act(async () => { root.render(<GraphScreen base="http://hub" project="example-shop" api={api} logins={logins} openFile={p => said.push(`file ${p}`)} openCommit={s => said.push(`commit ${s}`)} ask={t => said.push(`ask ${t}`)} />); });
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
  it("names the day it happened on in every time zone, and says a title once", async () => {
    vi.stubEnv("TZ", "America/New_York");
    const change = { title: "send a receipt", text: "send a receipt. Parts touched: The shop page.", at: "2026-12-30", commits: ["2222222"], files: ["server/orders.mjs", "web/src/api.js"] };
    await show(fake(async () => ({ ...READY, map: { ...map, recent: [change] } }))); await click("What changed");
    expect(panel()).toContain("Send a receiptWed, Dec 30Parts touched: The shop page.");
    await click("The parts"); await act(async () => { host.querySelector<HTMLElement>('[data-part="server"]')?.click(); });
    // Only the file that is its own.
    expect(panel()).toContain("1 changed file"); expect(panel()).not.toContain("2 changed files");
    vi.unstubAllEnvs();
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
    expect(said).toEqual(["make example-shop"]); expect(host.textContent).toContain("Reading the files and describing them: 40 of 2,920 done");
    answer = READY;
    await act(async () => { await vi.advanceTimersByTimeAsync(MAKING_MS); });
    expect(host.querySelector('[data-part="server"]')).not.toBeNull();
  });
  it("says how many files there are at once, and the rest when it is worked out, without a press", async () => {
    vi.useFakeTimers();
    let answer: MapStatus = { ...NONE, estimate: null, counting: { files: 3149, with: "claude", plan: null, available: ["claude"], possible: ["claude", "codex"] }, saved: "auto" };
    await show(fake(async () => answer));
    expect(host.textContent).toContain("This project has 3,149 files. How much of your Claude plan (Claude Code) the map takes is being worked out.");
    expect(host.textContent).not.toContain("could not be worked out");
    answer = { ...NONE, estimate: { files: 3149, tokens: 400_000, with: "claude", plan: null, available: ["claude"], possible: ["claude", "codex"] }, saved: "auto" };
    await act(async () => { await vi.advanceTimersByTimeAsync(MAKING_MS); });
    expect(host.textContent).toContain("about 400 thousand tokens"); expect(host.textContent).not.toContain("being worked out");
    // "Most left" stays saved: the plan it found is not named to the engine.
    await click("Make the map"); expect(said).toEqual(["make example-shop"]);
  });
  it("asks for the quick answer, and an older command line for the full one", async () => {
    const asked: string[] = []; let old = false;
    mockIPC((command, args) => {
      if (command !== "workspace_cli") return { value: "auto" };
      // SAFETY: the bridge command always carries its argument list.
      const line = (args as { args: string[] }).args.join(" "); asked.push(line);
      if (old && line.includes("--quick")) throw "trantor map: unknown argument --quick";
      return JSON.stringify({ state: "none", map: null, estimate: null, counting: line.includes("--quick") ? { files: 7, with: null, plan: null } : null });
    });
    expect((await createMapApi("http://hub").show("example-shop")).counting?.files).toBe(7); expect(asked).toEqual(["map show --quick --json"]);
    old = true; expect((await createMapApi("http://hub").show("example-shop")).state).toBe("none"); expect(asked.slice(1)).toEqual(["map show --quick --json", "map show --json"]);
  });
  it("says when no signed-in plan has enough left, until one is picked by hand", async () => {
    const low = "No signed-in plan has enough left to start now.", estimate = { files: 9, tokens: 9000, with: null, plan: null, available: ["claude" as const], possible: ["claude" as const, "kimi" as const], reason: low };
    await show(fake(async () => ({ ...NONE, estimate, saved: "auto" })));
    expect(host.textContent).toContain(low); expect(host.textContent).not.toContain("could not be checked");
    const select = host.querySelector("select");
    await act(async () => { if (select) { select.value = "kimi"; select.dispatchEvent(new Event("change", { bubbles: true })); } });
    expect(host.textContent).not.toContain(low);
  });
  it.each(["auto", "claude", null] as const)("chooses no plan and starts none while every plan is nearly empty, and says what is left (saved: %s)", async saved => {
    const at = new Date(2026, 11, 31, 17, 0).toISOString();
    const estimate = { files: 9, tokens: 9000, with: saved === "claude" ? saved : null, plan: null, available: ["claude" as const, "codex" as const], possible: ["claude" as const, "codex" as const],
      low: [{ plan: "claude" as const, left: 4, at }, { plan: "codex" as const, left: 0, at: null }] };
    await show(fake(async () => ({ ...NONE, estimate, saved })));
    expect(host.querySelector("select")?.value).toBe(""); expect(button("Make the map")?.disabled).toBe(true);
    for (const text of ["No signed-in plan has enough left", "Claude has 4% left, and has more from Dec 31, 5:00 PM.", "Codex is used up. When it has more is not known.", "The plan you pick reads"]) expect(host.textContent).toContain(text);
    expect(host.textContent).not.toContain("tokens of your");
    const select = host.querySelector("select");
    await act(async () => { if (select) { select.value = "claude"; select.dispatchEvent(new Event("change", { bubbles: true })); } });
    expect(button("Make the map")?.disabled).toBe(true); expect(host.textContent).toContain("Claude has 4% left"); expect(host.textContent).not.toContain("Codex is used up");
  });
  it("starts as before when what is left is not known", async () => {
    await show(fake(async () => ({ ...NONE, saved: "auto", estimate: { files: 9, tokens: 9000, with: null, plan: null, available: ["claude"], possible: ["claude"], reason: "Choose a signed-in plan. Its remaining allowance could not be checked." } })));
    expect(host.querySelector("select")?.value).toBe("claude"); expect(button("Make the map")?.disabled).toBe(false);
  });
  it("says so after a press too, and offers another plan", async () => {
    await show(fake(async () => ({ ...NONE, error: "No signed-in plan has enough left to start now.", saved: "auto" })));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("enough left"); expect(host.textContent).toContain("Pick another plan, or try again later.");
  });
  it("says it is saving in the last seconds of a first run, not that it updates", async () => {
    const run = { done: 9, total: 9, startedAt: "2026-01-01T00:00:00Z", phase: "saving" };
    await show(fake(async () => ({ ...READY, state: "making", progress: run, map: { ...map, madeAt: "2026-01-01T00:05:00Z" } })));
    expect(host.textContent).toContain("Saving the map…"); expect(host.textContent).not.toContain("Updating the map");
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
    expect(button("Try again")).toBeDefined();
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
    expect(said).toEqual(["update example-shop"]); expect(host.textContent).toContain("Updating the map: 1 of 30 done");
    expect(host.querySelector('[data-part="server"]')).not.toBeNull();
  });
  it("says when it goes on while the plan takes no more questions", async () => {
    const retryAt = new Date(2026, 11, 30, 16, 5).toISOString();
    await show(fake(async () => ({ ...NONE, state: "making", progress: { done: 4, total: 20, startedAt: "", pause: { reason: "limited", retryAt } } })));
    expect(host.textContent).toContain("It goes on at 4:05 PM."); expect(host.querySelector("progress")?.value).toBe(4);
  });
  it("shows no full bar when an update opens with the count of the run before", async () => {
    await show(fake(async () => ({ ...READY, state: "making", progress: { done: 20, total: 20, startedAt: "" } })));
    expect(host.textContent).toContain("Updating the map…"); expect(host.querySelector("progress")).toBeNull();
  });
  it("counts what the picked plan would take, and offers nothing for an empty folder", async () => {
    await show(fake(async () => ({ ...NONE, estimate: { files: 12, tokens: 120_000, with: null, plan: null, byPlan: { claude: 21_000 } } })));
    expect(host.textContent).toContain("about 120 thousand tokens");
    const select = host.querySelector("select");
    await act(async () => { if (select) { select.value = "claude"; select.dispatchEvent(new Event("change", { bubbles: true })); } });
    expect(host.textContent).toContain("about 21 thousand tokens of your Claude plan");
    await show(fake(async () => ({ ...NONE, estimate: { files: 0, tokens: 11_000, with: null, plan: null } })));
    expect(host.textContent).toContain("no files in it yet"); expect(host.querySelectorAll("button")).toHaveLength(0);
  });
  it("learns of new commits when somebody comes back to the window", async () => {
    let answer: MapStatus = { ...READY, behind: { commits: 0, files: 0 } };
    await show(fake(async () => answer)); expect(button("Update")).toBeUndefined();
    answer = { ...READY, behind: { commits: 2, files: 3 } };
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(host.querySelector(".pmap-age")?.textContent).toContain("2 commits ago"); expect(button("Update")).toBeDefined();
  });
  it("keeps the update in reach where no git can say how old the map is", async () => {
    await show(fake(async () => ({ ...READY, behind: null }))); await click("Update");
    expect(said).toEqual(["update example-shop"]);
  });
  it("says what is wrong when nothing could be read, and tries again", async () => {
    let tries = 0;
    await show(fake(async () => { if (++tries === 1) throw new Error("The project's folder is gone."); return READY; }));
    expect(host.textContent).toContain("The map could not be read"); expect(host.textContent).toContain("The project's folder is gone.");
    await act(async () => { host.querySelector("button")?.click(); });
    expect(host.querySelector('[data-part="server"]')).not.toBeNull();
  });
});

describe("when a plan cannot do it", () => {
  const OUT = "Claude is not logged in on this machine. Sign in and try the map again.", byPlan = { codex: 56_166, claude: 7_666, kimi: 33_166 };
  /** Every press begins a run, as the engine's does. */
  const runs = (answer: () => MapStatus) => fake(async () => ({ ...answer(), progress: { done: 0, total: 8, startedAt: new Date(Date.UTC(2027, 0, 1, 0, said.length)).toISOString() } }));
  const pick = (value: string) => act(async () => { const select = host.querySelector("select"); if (select) { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); } });
  const failed: MapStatus = { ...NONE, error: OUT, estimate: { files: 4, tokens: 56_166, with: null, plan: null, byPlan }, progress: { done: 0, total: 8, startedAt: "1" } };
  it("names the plan that isn't signed in, opens its sign-in, and tries again with it or with another", async () => {
    await show(runs(() => failed));
    expect(host.querySelector("h2")?.textContent).toBe("The map of example-shop could not be made");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Claude isn't signed in on this Mac.");
    expect(host.querySelector("select")?.value).toBe("claude"); expect(host.textContent).toContain("about 7.7 thousand tokens of your Claude plan");
    await click("Sign in to Claude"); await click("Cancel sign-in"); await click("Close"); await click("Try again");
    await pick("kimi"); expect(host.textContent).toContain("about 33 thousand tokens of your Kimi Code plan"); expect(button("Sign in to")).toBeUndefined();
    await click("Try again");
    expect(said).toEqual(["sign in here claude", "make example-shop claude", "make example-shop kimi"]);
  });
  it("sees a run that fails at once with the same words, and does not wait for it", async () => {
    let answer = failed;
    await show(fake(async () => answer)); answer = { ...failed, progress: { done: 0, total: 8, startedAt: "2" } };
    await click("Try again");
    expect(host.textContent).not.toContain("is being made"); expect(button("Try again")).toBeDefined();
  });
  it("keeps the choice after one was saved, with each plan's own tokens, and saves only another one", async () => {
    const saved: MapStatus = { ...NONE, estimate: { files: 4, tokens: 7_666, with: "claude", plan: "Claude plan", byPlan, available: ["claude", "codex"], possible: ["claude", "codex", "kimi"] } };
    await show(runs(() => saved));
    expect(host.querySelector("select")?.value).toBe("claude"); expect(host.textContent).toContain("about 7.7 thousand tokens");
    expect([...host.querySelectorAll("option")].map(o => o.textContent)).toEqual(["ChatGPT plan (Codex)", "Claude plan (Claude Code)", "Kimi Code plan, not signed in"]);
    await click("Make the map"); await pick("codex"); expect(host.textContent).toContain("about 56 thousand tokens of your ChatGPT plan");
    await click("Make the map"); expect(said).toEqual(["make example-shop", "make example-shop codex"]);
  });
  const OUTSIDE: MapStatus = { ...NONE, saved: "claude", estimate: { files: 4, tokens: 56_166, with: null, plan: null, byPlan, available: ["codex"], possible: ["claude", "codex"] } };
  const INSIDE: MapStatus = { ...OUTSIDE, estimate: { files: 4, tokens: 7_666, with: "claude", plan: "Claude plan", byPlan, available: ["claude", "codex"], possible: ["claude", "codex"] } };
  const dialog = () => host.querySelector('[role="dialog"]'), page = () => host.querySelector(".pmap-start")?.textContent ?? "";
  it("keeps the saved plan in the field while it is signed out, and says so", async () => {
    await show(fake(async () => OUTSIDE));
    expect(host.querySelector("select")?.value).toBe("claude"); expect(host.querySelector("select")?.selectedOptions[0]?.textContent).toBe("Claude plan (Claude Code), not signed in");
    expect(page()).toContain("Claude isn't signed in on this Mac."); expect(page()).toContain("about 7.7 thousand tokens of your Claude plan");
    expect(button("Sign in to Claude")).toBeDefined(); expect(button("Sign in to Codex")).toBeUndefined();
  });
  it("opens the sign-in over the page, checks again when it ends, and is ready to make the map", async () => {
    let answer = OUTSIDE, hold: (() => void) | undefined;
    const reads = vi.fn(async () => { if (reads.mock.calls.length > 1) await new Promise<void>(go => { hold = go; }); return answer; });
    await show(fake(reads)); await click("Sign in to Claude");
    expect(dialog()?.textContent).toContain("Sign in to Claude on this Mac"); expect(page()).toContain("Finish signing in to Claude in the window."); expect(button("Make the map")).toBeUndefined();
    await click("Close"); expect(dialog()).toBeNull(); expect(page()).toContain("Finish signing in to Claude in the window.");
    await click("Show the window"); expect(dialog()).not.toBeNull(); expect(said).toEqual(["sign in here claude"]);
    answer = INSIDE; await act(async () => { exit(0); });
    expect(dialog()).toBeNull(); expect(page()).toContain("Checking the sign-in…");
    await act(async () => { hold?.(); });
    expect(page()).toContain("Claude is signed in."); expect(page()).not.toContain("isn't signed in"); expect(button("Sign in to")).toBeUndefined();
    await click("Make the map"); expect(said).toEqual(["sign in here claude", "make example-shop"]);
  });
  it.each([["is cancelled", () => click("Cancel")], ["fails", () => act(async () => { exit(1); })]])("says that it isn't signed in yet when the sign-in %s", async (_, end) => {
    await show(fake(async () => OUTSIDE)); await click("Sign in to Claude"); await click("Close"); await end();
    expect(page()).toContain("Claude isn't signed in yet."); expect(button("Sign in to Claude")).toBeDefined();
  });
  it("still knows after the app was closed that somebody signed in after the failed update", async () => {
    const kept = new Map<string, string>(); vi.stubGlobal("localStorage", { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) });
    const failed = (startedAt: string): MapStatus => ({ ...READY, saved: "claude", error: "Claude is not logged in on this machine. Sign in and try the map again.", progress: { done: 0, total: 9, startedAt } });
    kept.set("trantor.signedInHere", JSON.stringify({ claude: Date.parse("2026-12-30T10:00:00Z") }));
    await show(fake(async () => failed("2026-12-30T09:00:00Z"))); expect(host.textContent).not.toContain("isn't signed in");
    // A run that failed for it after that sign-in still says so.
    await act(async () => root.unmount()); root = createRoot(host);
    await show(fake(async () => failed("2026-12-30T11:00:00Z"))); expect(host.textContent).toContain("Claude isn't signed in on this Mac.");
  });
  it("forgets the failed run's reason once somebody signed in after it, over a map too", async () => {
    let answer: MapStatus = { ...INSIDE, error: OUT, progress: { done: 0, total: 8, startedAt: "2026-01-01T00:00:00Z" } };
    await show(fake(async () => answer)); expect(host.querySelector("h2")?.textContent).toContain("could not be made");
    await click("Sign in to Claude"); await act(async () => { exit(0); });
    expect(host.querySelector("h2")?.textContent).toBe("example-shop has no map yet"); expect(page()).toContain("Claude is signed in."); expect(button("Make the map")).toBeDefined();
    act(() => root.unmount()); root = createRoot(host); answer = { ...answer, state: "ready", map };
    await show(fake(async () => answer)); expect(host.querySelector('[role="alert"]')?.textContent?.trim()).toBe("The update did not work. This is the map from before.");
    await click("Update the map"); expect(said[said.length - 1]).toBe("update example-shop");
    // A run that fails for it after that sign-in counts again.
    act(() => root.unmount()); root = createRoot(host); answer = { ...answer, progress: { done: 0, total: 8, startedAt: "2999-01-01T00:00:00Z" } };
    await show(fake(async () => answer)); expect(host.querySelector('[role="alert"]')?.textContent).toContain("Claude isn't signed in on this Mac.");
  });
  it("calls a whole map whose update failed the one from before, whatever its date", async () => {
    await show(fake(async () => ({ ...READY, error: OUT, progress: { done: 0, total: 8, startedAt: "2020-01-01T00:00:00Z", phase: "finished" } })));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("The update did not work. This is the map from before."); expect(host.textContent).not.toContain("not finished");
  });
  describe("a map that Settings gives no agent", () => {
    const NOBODY: MapStatus = { ...READY, saved: null, behind: { commits: 3, files: 4 }, estimate: INSIDE.estimate }, notice = () => host.querySelector(".pmap-notice");
    const waits = async () => {
      expect(host.querySelector("select")?.selectedOptions[0]?.textContent).toBe("Choose a plan"); expect(notice()?.textContent).toContain("No plan is chosen for this map.");
      expect(button("Update the map")?.disabled).toBe(true); expect(said).toEqual([]); expect(host.querySelector('[data-part="server"]')).not.toBeNull();
      await pick("claude"); await click("Update the map"); expect(said).toEqual(["update example-shop claude"]);
    };
    it("asks for one on Update, with nothing chosen for the person, and starts only then", async () => { await show(fake(async () => NOBODY)); expect(notice()).toBeNull(); await click("Update"); await waits(); });
    it("asks the same when a run failed for want of one", async () => { await show(fake(async () => ({ ...NOBODY, error: "Choose a signed-in plan to update this map; the saved map has been kept." }))); await waits(); });
    it("shows the plan from Settings, not the one of the last run, and keeps the one with the most left as it is", async () => {
      let saved: MapStatus["saved"] = "codex";
      await show(fake(async () => ({ ...NOBODY, saved, error: "It broke." }))); expect(host.querySelector("select")?.value).toBe("codex"); await click("Try again");
      act(() => root.unmount()); root = createRoot(host); saved = "auto";
      await show(fake(async () => ({ ...NOBODY, saved, error: "It broke." }))); expect(host.querySelector("select")?.value).toBe("claude"); await click("Try again");
      expect(said).toEqual(["update example-shop", "update example-shop"]);
    });
  });
  it("does not lend one plan's tokens to another", async () => {
    await show(fake(async () => ({ ...NONE, estimate: { files: 4, tokens: 7_666, with: "claude", plan: "Claude plan" } }))); await pick("kimi");
    expect(host.textContent).toContain("How much of your Kimi Code plan that takes could not be worked out."); expect(host.textContent).not.toContain("7.7");
  });
  it("keeps the old map when an update fails, says why, and tries again", async () => {
    await show(runs(() => ({ ...READY, behind: { commits: 0, files: 0 }, error: OUT, estimate: { files: 4, tokens: 1, with: "claude", plan: null } })));
    expect(host.querySelector('[data-part="server"]')).not.toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("The update did not work. This is the map from before. Claude isn't signed in on this Mac.");
    await click("Try again"); await pick("codex"); await click("Try again");
    expect(said).toEqual(["update example-shop", "update example-shop codex"]);
  });
  it("offers another try when no part has a text, and beside what is missing when some have none", async () => {
    const bare = (ids: (id: string) => boolean): MapStatus => ({ ...READY, behind: { commits: 0, files: 0 }, map: { ...map, parts: map.parts.map(p => ids(p.id) ? { ...p, summary: "" } : p) } });
    let answer = bare(() => true);
    await show(runs(() => answer)); expect(host.textContent).toContain("The parts have no descriptions yet."); await click("Try again");
    act(() => root.unmount()); root = createRoot(host); answer = bare(id => id === "server");
    await show(runs(() => answer)); expect(host.querySelector(".pmap-notice")).toBeNull(); await click("Try the missing ones again");
    expect(said).toEqual(["update example-shop codex", "update example-shop"]);
  });
  it.each(["1 file could not be described. Update tries it again.", "7 files could not be described. Update tries them again."])("has a button for files that failed, also without new commits: %s", async why => {
    await show(runs(() => ({ ...READY, behind: { commits: 0, files: 0 }, map: { ...map, missing: [{ part: null, why }] } })));
    expect(button("Update")).toBeUndefined(); await click("Try the missing ones again"); expect(said).toEqual(["update example-shop"]);
  });
  it("has no such button for files that were left out to spare the plan", async () => {
    await show(runs(() => ({ ...READY, behind: { commits: 0, files: 0 }, map: { ...map, missing: [{ part: null, why: "2,943 less used files have no description yet, to keep the use of your plan down." }] } })));
    expect(button("Try the missing ones again")).toBeUndefined();
  });
  it("says which stage it is at when all files are read", async () => {
    await show(fake(async () => ({ ...NONE, state: "making", progress: { done: 4, total: 4, startedAt: "", phase: "flows" } })));
    expect(host.textContent).toContain("Working out what happens step by step…");
  });
});

describe("a big project, and a map that is there before its run is through", () => {
  const BEGAN = "2026-12-29T17:50:00.000Z", BEFORE: MapStatus = { ...READY, behind: { commits: 0, files: 0 } }; // the map in the fixture is from 18:00
  const partial = (patch: Partial<MapStatus>): MapStatus => ({ ...BEFORE, map: { ...map, summary: "", flows: [] }, progress: { done: 9, total: 9, startedAt: BEGAN, phase: "flows" }, ...patch });
  const big = (describes?: number | null): MapStatus => ({ ...NONE, estimate: { files: 3149, describes, tokens: 390_000, with: "claude", plan: "Claude plan" } });
  it("says before the click how many files get a text, and what is sent to which plan", async () => {
    await show(fake(async () => big(380)));
    expect(host.textContent).toContain("An agent describes the 380 most used of 3,149 files. The others are shown with their name. That takes about 390 thousand tokens");
    expect(host.textContent).toContain("Your Claude plan (Claude Code) reads the code, the README and the docs folder. Of data files it gets only their structure, of other notes only their length.");
    expect(button("Make the map")).toBeDefined();
  });
  it("counts the described files for the plan in the field, not for another one", async () => {
    await show(fake(async () => ({ ...NONE, estimate: { files: 3149, describes: 87, tokens: 398_535, with: null, plan: null, byPlan: { codex: 398_535, claude: 399_289, kimi: 391_962 }, describesByPlan: { codex: 87, claude: 215, kimi: 123 }, available: ["claude", "codex"] } })));
    expect(host.textContent).toContain("An agent describes the 215 most used of 3,149 files.");
    await act(async () => { const select = host.querySelector("select"); if (select) { select.value = "kimi"; select.dispatchEvent(new Event("change", { bubbles: true })); } });
    expect(host.textContent).toContain("An agent describes the 123 most used of 3,149 files.");
  });
  const EMPTIED = { files: 3149, tokens: 398_535, with: null, plan: null, possible: ["claude" as const, "codex" as const, "kimi" as const], low: (["claude", "kimi"] as const).map(plan => ({ plan, left: 3, at: null })) };
  const choose = (plan: string) => act(async () => { const select = host.querySelector("select"); if (select) { select.value = plan; select.dispatchEvent(new Event("change", { bubbles: true })); } });
  it("speaks of no signed-out plan while none is chosen", async () => {
    await show(fake(async () => ({ ...NONE, saved: "claude", estimate: { ...EMPTIED, available: ["claude", "kimi"] } })));
    expect(host.querySelector("select")?.value).toBe(""); expect(host.textContent).not.toContain("isn't signed in on this Mac");
    await choose("codex"); expect(host.textContent).toContain("Codex isn't signed in on this Mac.");
  });
  it.each([{ codex: 79, claude: 200 }, undefined])("says no plan's number of described files while none is chosen (%o)", async describesByPlan => {
    await show(fake(async () => ({ ...NONE, saved: "claude", estimate: { ...EMPTIED, describes: 79, describesByPlan, available: ["claude", "codex", "kimi"] } })));
    expect(host.querySelector("select")?.value).toBe(""); expect(host.textContent).not.toContain("79");
    expect(host.textContent).toContain("An agent describes the most used of 3,149 files. The others are shown with their name.");
    await choose("codex"); expect(host.textContent).toContain("the 79 most used of 3,149 files");
  });
  it.each([undefined, null, 3149])("says all files are read when all are described (%s)", async describes => {
    await show(fake(async () => big(describes)));
    expect(host.textContent).toContain("an agent reads 3,149 files once."); expect(host.textContent).not.toContain("most used");
  });
  it("marks a file and a part without a text, also in the search, but not a file that is gone", async () => {
    const [first] = map.files.filter(f => f.part === "server"), bare: ProjectMap = { ...map, parts: map.parts.map(p => p.id === "server" ? { ...p, summary: "" } : p), files: map.files.map(f => f === first ? { ...f, summary: "" } : f), recent: [{ title: "Tidy up", text: "Tidy up", at: "2026-12-29", commits: [], files: ["gone/old.mjs"] }] };
    await show(fake(async () => ({ ...BEFORE, map: bare })));
    expect(host.querySelector('[data-part="server"]')?.textContent).toContain("Not described yet");
    await type("Find a part or a file", first.path);
    expect(host.querySelector("aside .pmap-file")?.textContent).toBe(`${first.name}Not described yet${first.path}`);
    await type("Find a part or a file", ""); await click("What changed"); await click("Tidy up");
    expect(panel()).toContain("gone/old.mjs"); expect(panel()).not.toContain("Not described yet");
  });
  it("shows the map while the stories are made, says so in their place, and fills them in", async () => {
    vi.useFakeTimers();
    let answer = partial({ state: "making" });
    await show(fake(async () => answer));
    expect(host.querySelector('[data-part="server"]')).not.toBeNull();
    expect(host.querySelector(".pmap-head")?.textContent).toContain("still being written"); expect(host.querySelector(".pmap-age")).toBeNull();
    await click("What happens when");
    expect(panel()).toContain("The stories are still being made."); expect(panel()).not.toContain("could be found out");
    answer = BEFORE; await act(async () => { await vi.advanceTimersByTimeAsync(MAKING_MS); });
    expect(panel()).toContain("Placing an order"); expect(panel()).not.toContain("still being made");
  });
  it.each([["Updating the map…", map.flows], ["Working on the map…", []]])("does not go back to looking through files when a run ends or an update begins: %s", async (text, flows) => {
    await show(fake(async () => partial({ state: "making", map: { ...map, flows }, progress: { done: 9, total: 9, startedAt: BEGAN, phase: "finished" } })));
    expect(host.querySelector(".pmap-progress")?.textContent).toBe(text);
  });
  it("calls a first map that was cut off unfinished, not the one from before, and goes on with it", async () => {
    await show(fake(async () => partial({ error: "The last run stopped before it finished. The next one goes on from there." })));
    const notice = host.querySelector('[role="alert"]')?.textContent;
    expect(notice).toContain("The map is not finished. This is what is there so far."); expect(notice).not.toContain("from before");
    await click("What happens when"); expect(panel()).toContain("The last run stopped before it got to them.");
    await click("Try again"); expect(said).toEqual(["update example-shop codex"]);
  });
});

describe("the way to the engine", () => {
  type Call = { args: string[]; project: string };
  it("reads, makes and updates through the command line, in the project's own folder", async () => {
    const calls: Call[] = [];
    mockIPC((command, args) => {
      if (command === "config_command") return "{}";
      // SAFETY: the bridge under test always sends these two fields.
      calls.push(args as Call);
      return JSON.stringify(calls.length === 1 ? { state: "ready", map } : { started: true });
    });
    const api = createMapApi("http://hub");
    expect((await api.show("example-shop")).map?.parts).toHaveLength(map.parts.length);
    await api.make("example-shop"); await api.update("example-shop");
    expect(calls.map(c => c.args.join(" "))).toEqual(["map show --quick --json", "map make --yes --background --json", "map update --yes --background --json"]);
    expect(calls.every(c => c.project === "example-shop")).toBe(true);
  });
  it("reads a map whose files came without any text", async () => {
    mockIPC(() => JSON.stringify({ state: "ready", map: { ...map, files: map.files.map(({ path, part }) => ({ path, part, name: null })) } }));
    const files = (await createMapApi("http://hub").show("example-shop")).map?.files;
    expect(files).toHaveLength(map.files.length); expect(files?.every(f => f.name === "" && f.summary === "")).toBe(true);
  });
  it("leaves out an estimate that is not whole", async () => {
    let estimate: Partial<NonNullable<MapStatus["estimate"]>> = { files: 9 };
    mockIPC(() => JSON.stringify({ state: "none", map: null, estimate }));
    expect((await createMapApi("http://hub").show("example-shop")).estimate).toBeNull();
    estimate = { files: 9, tokens: 4000, with: null, plan: null };
    expect((await createMapApi("http://hub").show("example-shop")).estimate).toEqual(estimate);
  });
  it("reads what Settings says, also when the estimate names the plan of the last run", async () => {
    const asked: string[] = [];
    let value = "claude";
    mockIPC((command, args) => {
      // SAFETY: the config command sends its words as "args".
      const words = (args as Call).args.join(" ");
      if (command === "config_command") { asked.push(words); return JSON.stringify({ value }); }
      return JSON.stringify({ state: "none", map: null, estimate: { files: 9, tokens: 4000, with: "codex", plan: null } });
    });
    const api = createMapApi("http://hub");
    expect((await api.show("example-shop")).saved).toBe("claude"); expect(asked).toEqual(["--json -- get projects.example-shop.map.namer"]);
    value = "auto"; expect((await api.show("example-shop")).saved).toBe("auto");
    value = ""; expect((await api.show("example-shop")).saved).toBeNull();
  });
  it.each([["is empty", () => null], ["fails", () => { throw new Error("no such setting"); }]])("shows the map when the answer about the setting %s", async (_, answer) => {
    mockIPC(command => command === "config_command" ? answer() : JSON.stringify({ state: "ready", map }));
    expect(await createMapApi("http://hub").show("example-shop")).toMatchObject({ state: "ready", saved: undefined, map: { project: "example-shop" } });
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
