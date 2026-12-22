// @vitest-environment happy-dom
// #17626: What's new opened under the native page, so its Close could not be reached.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { WhatsNewSheet } from "../../shell/WhatsNew";
import { BrowserTab } from "./BrowserTab";
import { EMPTY_BROWSER_STATE } from "./browserModel";
import { pageCovered } from "./browserCover";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
let visible: unknown[];
beforeEach(() => {
  vi.useFakeTimers();
  visible = [];
  const state = { ...EMPTY_BROWSER_STATE, project: "demo", url: "http://localhost:3000/", active_page: "pg1" };
  mockIPC(async (command, args) => {
    if (command === "browser_set_visible") visible.push(args);
    if (command === "browser_state" || command === "browser_open") return state;
    return command === "browser_steps" ? [] : null;
  }, { shouldMockEvents: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); });

const place = (el: Element, left: number, top: number, width: number, height: number) => {
  // SAFETY: only the edges and size are read.
  el.getBoundingClientRect = () => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;
};
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(250); });

it("hides the page while What's new is open and brings it back on Close", async () => {
  const show = (notes: boolean) => act(async () => {
    root.render(<><BrowserTab project="demo" onMaximize={() => {}} />{notes && <WhatsNewSheet title="What's new" md="- One" onClose={() => {}} />}</>);
  });
  await show(false);
  await settle();
  expect(visible[visible.length - 1]).toEqual({ project: "demo", visible: true });
  await show(true);
  await settle();
  expect(visible[visible.length - 1]).toEqual({ project: "demo", visible: false });
  await show(false);
  await settle();
  expect(visible[visible.length - 1]).toEqual({ project: "demo", visible: true });
});

it("counts a menu only where it overlaps the page", () => {
  const region = document.createElement("div");
  const menu = document.createElement("div");
  menu.setAttribute("role", "menu");
  host.append(region, menu);
  place(region, 600, 200, 1000, 900);
  place(menu, 20, 200, 220, 300);
  expect(pageCovered(region)).toBe(false);
  place(menu, 700, 40, 220, 300);
  expect(pageCovered(region)).toBe(true);
  menu.hidden = true;
  expect(pageCovered(region)).toBe(false);
});
