// @vitest-environment happy-dom
// #14842: a seat tab carries its own Stop seat / Swap agent menu (right-click) and a hover stop, the
// orchestrator never does. The only fakes are the crew boundary (start/stop/swap) and the Tauri IPC.
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { FileHold } from "../../../shared/api/client";
import type { PaneTarget } from "../../../features/workspace/paneTargets";
import { needsPulse, SeatStrip } from "./SeatStrip";
import { seatViews } from "./seatModel";
import type { Crew } from "./useCrew";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TARGETS: PaneTarget[] = [
  { key: "__orchestrator__", label: "orchestrator", agent: "orch", brand: "orchestrator", session: "Mac:trantor", online: true, status: "working", isOrchestrator: true },
  { key: "codex-8:trantor", label: "codex-8", agent: "codex-8", brand: "codex", session: "codex-8:trantor", online: true, status: "working · card 1", machine: "remotehost", isOrchestrator: false },
];

let host: HTMLDivElement;
let root: Root;
let crew: Crew;
let stops: string[];
let swaps: [string, string][];

beforeEach(() => {
  mockIPC(() => null);
  stops = [];
  swaps = [];
  crew = {
    available: [{ id: "kimi", label: "Kimi", launch: "kimi", cli: "kimi", installed: true, enabled: true, isDefault: false, homepage: "", install: "" }],
    notice: null, busy: false,
    start: async () => {}, stopHelper: async () => {}, dismiss: () => {},
    stop: async seat => { stops.push(seat); },
    swap: async (seat, to) => { swaps.push([seat, to]); },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });

const mount = async () => {
  await act(async () => {
    root.render(<SeatStrip project="trantor" seats={seatViews(TARGETS, [], [], [], "this-mac")} selectedKey="__orchestrator__" onSelect={() => {}}
      layout="focus" onLayout={() => {}} crew={crew} cards={[]} mayDo={null} needs={{}} />);
  });
};
const tabBox = (name: string) => [...host.querySelectorAll<HTMLElement>('[role="tab"]')].find(t => (t.getAttribute("aria-label") ?? "").startsWith(name))?.parentElement ?? null;
const rightClick = (el: Element | null) => act(async () => {
  const e = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 120, clientY: 90 });
  el?.dispatchEvent(e);
  return e.defaultPrevented;
});
const click = (el: Element | null | undefined) => act(async () => { if (el instanceof HTMLElement) el.click(); });
const menu = () => host.querySelector<HTMLElement>('[data-point-menu] [role="menu"]');
const item = (label: string) => [...host.querySelectorAll<HTMLElement>('[data-point-menu] button')].find(b => b.textContent === label);

describe("seat tab menu (#14842)", () => {
  it("right-click on a crew seat tab opens Stop seat and Swap agent, and Stop asks before it stops", async () => {
    await mount();
    expect(await rightClick(tabBox("codex-8"))).toBe(true);
    expect(menu()?.getAttribute("aria-label")).toBe("codex-8 actions");
    expect(item("Swap agent")).toBeTruthy();
    await click(item("Stop seat"));
    expect(stops).toEqual([]);
    expect(menu()?.getAttribute("aria-label")).toBe("Stop codex-8?");
    await click(item("Stop codex-8"));
    expect(stops).toEqual(["codex-8"]);
    expect(menu()).toBeNull();
  });

  it("Swap agent from the tab swaps that seat", async () => {
    await mount();
    await rightClick(tabBox("codex-8"));
    await click(item("Swap agent"));
    await click(item("Kimi"));
    expect(swaps).toEqual([]);
    await click(item("Swap to Kimi"));
    expect(swaps).toEqual([["codex-8", "kimi"]]);
  });

  it("keeps exhausted replacements visible with their reset and prevents selection", async () => {
    crew.choices = [{ ...crew.available[0], disabledReason: "No usable provider quota · resets tomorrow at 10:00" }];
    crew.available = [];
    await mount();
    await rightClick(tabBox("codex-8"));
    await click(item("Swap agent"));
    expect(item("Kimi")?.hasAttribute("disabled")).toBe(true);
    expect(menu()?.textContent).toContain("resets tomorrow at 10:00");
    await click(item("Kimi"));
    expect(swaps).toEqual([]);
  });

  it("hides add, stop and swap controls when disabled in settings", async () => {
    crew.controlsVisible = false;
    await mount();
    expect(await rightClick(tabBox("codex-8"))).toBe(false);
    expect(host.querySelector('button[aria-label="Add a seat"]')).toBeNull();
    expect(tabBox("codex-8")?.querySelector("[data-tab-corner]")).toBeNull();
  });

  it("the hover stop opens straight on the confirmation", async () => {
    await mount();
    const stop = tabBox("codex-8")?.querySelector<HTMLElement>('[data-tab-corner] button');
    expect(stop?.getAttribute("aria-label")).toBe("Stop codex-8");
    await click(stop);
    expect(menu()?.getAttribute("aria-label")).toBe("Stop codex-8?");
    await click(item("Stop codex-8"));
    expect(stops).toEqual(["codex-8"]);
  });

  it("the orchestrator tab has no menu and no hover stop", async () => {
    await mount();
    expect(await rightClick(tabBox("orchestrator"))).toBe(false);
    expect(menu()).toBeNull();
    expect(tabBox("orchestrator")?.querySelector("[data-tab-corner]")).toBeNull();
  });

  it("Escape closes the tab menu without stopping anything", async () => {
    await mount();
    await rightClick(tabBox("codex-8"));
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(menu()).toBeNull();
    expect(stops).toEqual([]);
  });
});

describe("the seat tab's hover card and its menu (#14842)", () => {
  const card = () => document.querySelector<HTMLElement>(".v2-hovercard");
  // React's onPointerEnter/Leave listen to pointerover/pointerout.
  const enter = (el: Element | null) => act(async () => { el?.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })); });
  const leave = (el: Element | null) => act(async () => { el?.dispatchEvent(new PointerEvent("pointerout", { bubbles: true, relatedTarget: document.body })); });
  const rest = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("opens below the tab with the machine secondary to the seat name", async () => {
    await mount();
    await enter(tabBox("codex-8"));
    await rest(300);
    expect(card()).toBeNull();
    await rest(150);
    expect(card()).toBeTruthy();
    expect(card()?.querySelector("[data-seat-machine]")?.textContent).toBe("remotehost");
    expect(tabBox("codex-8")?.querySelector("[data-tab-badge]")?.textContent).toBe("codex-8");
  });

  it("a right-click closes the card, it stays closed after the menu closes until the pointer re-enters", async () => {
    await mount();
    const tab = tabBox("codex-8");
    await enter(tab);
    await rest(450);
    expect(card()).toBeTruthy();
    await rightClick(tab);
    expect(menu()).toBeTruthy();
    expect(card()).toBeNull();
    await rest(1000);
    expect(card()).toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(menu()).toBeNull();
    await rest(1000);
    expect(card()).toBeNull();
    await leave(tab);
    await enter(tab);
    await rest(450);
    expect(card()).toBeTruthy();
  });

  it("the tab menu stacks above any popover, the hover card included", async () => {
    await mount();
    await rightClick(tabBox("codex-8"));
    const z = (cls: string) => Number(/\bz-\[?(\d+)\]?/.exec(cls)?.[1] ?? 0);
    expect(z(menu()?.className ?? "")).toBeGreaterThan(50);
    await click(item("Swap agent"));
    expect(z(menu()?.className ?? "")).toBeGreaterThan(50);
  });
});

describe("a working seat's astronaut (#14842)", () => {
  it("a remote seat mid-turn wears the working pose, the one the tab's terminal signal reads", async () => {
    await mount();
    const art = tabBox("codex-8")?.querySelector<HTMLElement>(".v2-sa-box");
    expect(art?.dataset.state).toBe("working");
    expect(art?.querySelector(".v2-sa.working .ky")).toBeTruthy();
  });

  it("the seat caption sits under the astronaut instead of over its typing hands", async () => {
    await mount();
    const button = tabBox("codex-8")?.querySelector<HTMLElement>('[role="tab"]');
    expect(tabBox("codex-8")?.querySelector("[data-tab-badge]")?.textContent).toBe("codex-8");
    expect(button?.className).toContain("items-start");
    expect(button?.className).not.toContain("items-center");
  });
});

// #14916 (S8): board 35's seat motion. Working seats sweep and sheen; a new needs-you request pulses once.
describe("seat motion (S8)", () => {
  it("pulses once per new request, never on a repeated poll or a remount after the ring has played", () => {
    expect(needsPulse("s8-a", "approve edit a.ts", 1000)).toBe(true);
    expect(needsPulse("s8-a", "approve edit a.ts", 1500)).toBe(true);
    expect(needsPulse("s8-a", "approve edit a.ts", 2200)).toBe(false);
    expect(needsPulse("s8-a", "approve push", 2300)).toBe(true);
    expect(needsPulse("s8-a", null, 2400)).toBe(false);
    expect(needsPulse("s8-a", "approve push", 9000)).toBe(true);
  });

  it("draws the sweep only on working tabs and pulses a fresh needs-you tab once, not again on a re-render", async () => {
    // A pending file hold puts codex-8 in needs-you, the way the hub reports it.
    const hold: FileHold = { id: 7, project: "trantor", file: "src/a.ts", session: "codex-8:trantor", other: "glm-5:trantor", status: "pending", ts: Date.now() };
    const draw = () => act(async () => {
      root.render(<SeatStrip project="trantor" seats={seatViews(TARGETS, [hold], [], [], "this-mac")} selectedKey="__orchestrator__" onSelect={() => {}}
        layout="focus" onLayout={() => {}} crew={crew} cards={[]} mayDo={null} needs={{ "codex-8:trantor": "approve edit a.ts" }} />);
    });
    await mount();
    expect(tabBox("orchestrator")?.querySelector(".ws-sweep")).not.toBeNull();
    expect(tabBox("orchestrator")?.querySelector('[data-status-glyph="working"]')).not.toBeNull();
    expect(host.querySelector("[data-ws-seats]")).not.toBeNull();
    await draw();
    const status = tabBox("codex-8")?.querySelector<HTMLElement>(".ws-seat-status");
    expect(status).toBeInstanceOf(HTMLElement);
    expect(tabBox("codex-8")?.querySelector(".ws-sweep")).toBeNull();
    expect(status?.querySelector('[data-status-glyph="needs"]')).not.toBeNull();
    expect(status?.dataset.pulse).toBe("true");
    // The next poll repeats the same request: the same element stays, so the one-shot ring is not restarted.
    await draw();
    expect(tabBox("codex-8")?.querySelector(".ws-seat-status")).toBe(status);
  });

  const css = readFileSync(new FileURL("./workspaceMotion.css", import.meta.url), "utf8");
  it("runs the sweep at 1800ms, the sheen at 3600ms, entry at 350ms, a 2px/100ms lift and a 700ms one-shot pulse", () => {
    expect(css).toMatch(/\[data-vitality="lively"\] \.ws-sweep \{ animation: ws-sweep 1800ms linear infinite/);
    expect(css).toMatch(/\[data-vitality="lively"\] \.ws-sheen \{ animation: ws-sheen 3600ms linear infinite/);
    expect(css).toMatch(/\.ws-seat-motion\[data-frame="7"\] \.ws-sweep \{ transform: translateX/);
    expect(css).toMatch(/data-working="true"\] \{ animation: ws-enter var\(--v2-motion-slow\)/);
    expect(css).toMatch(/:hover \{ transform: translateY\(-2px\)/);
    expect(css).toMatch(/transition: transform var\(--v2-motion-instant\)/);
    expect(css).toMatch(/animation: ws-pulse 700ms var\(--v2-ease-enter\) 1 forwards/);
  });

  it("keeps a static cyan edge and no sheen, pulse or lift under Calm and Reduce Motion", () => {
    expect(css).toMatch(/\[data-motion="off"\] \.ws-sweep \{ background-image: none; background-color: var\(--v2-working\); \}/);
    expect(css).toMatch(/\[data-motion="off"\] \.ws-sheen, \[data-motion="off"\] \.ws-seat-status::after \{ display: none/);
    expect(css).toMatch(/\[data-motion="off"\] \[data-ws-seats\][^{]*:hover \{ transform: none/);
    const reduced = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    expect(reduced).toMatch(/\.ws-sheen, \.ws-seat-status::after \{ display: none/);
    expect(reduced).toMatch(/transform: none; box-shadow: none; transition: none/);
  });
});
