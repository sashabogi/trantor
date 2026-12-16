// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockIPC, mockWindows, clearMocks } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { BrowserBar } from "./BrowserBar";
import { EMPTY_BROWSER_STATE, type BrowserState } from "./browserModel";

// SAFETY: React's test flag enables act for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let state: BrowserState;
let calls: { command: string; args: unknown }[];
let measure: () => void;
beforeEach(() => {
  calls = [];
  mockWindows("browser-trantor");
  state = { ...EMPTY_BROWSER_STATE, project: "trantor", popped_out: true, url: "https://example.com/path", title: "Example", active_page: "one", can_forward: true,
    pages: [{ id: "one", url: "https://example.com/path", title: "Example", loading: false, driver: null }] };
  mockIPC((command, args) => { calls.push({ command, args }); return command === "browser_state" ? state : null; }, { shouldMockEvents: true });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { measure = callback; }
    observe() {} disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const bottom = this.getAttribute("role") === "menu" ? 590 : this.querySelector('[aria-label="Find in page"]') ? 108 : 72;
    return { x: 0, y: 0, top: 0, left: 0, right: 900, width: 900, height: bottom, bottom, toJSON: () => ({}) };
  });
  vi.stubGlobal("innerWidth", 900);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
const mount = () => act(async () => root.render(<BrowserBar project="trantor" />));
const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
const click = (el: HTMLElement | null) => act(async () => { expect(el).not.toBeNull(); el?.click(); });
const resized = () => calls.filter(c => c.command === "browser_bar_resize").slice(-1)[0]?.args;

it("renders one-page strip, shared controls and Put back without placing the native page", async () => {
  await mount();
  expect(host.querySelector('[role="tablist"]')).not.toBeNull();
  for (const name of ["Back", "Forward", "Reload", "Desktop", "Tablet", "Phone", "Inspect the page", "More"]) expect(button(name)).not.toBeNull();
  expect(button("Maximize the browser")).toBeNull();
  await click(button("Put back into the Workspace"));
  expect(calls).toContainEqual({ command: "browser_put_back", args: { project: "trantor" } });
  expect(calls.some(c => ["browser_open", "browser_set_rect", "browser_set_visible"].includes(c.command))).toBe(false);
  expect(calls.filter(c => c.command === "plugin:window|set_title").slice(-1)[0]?.args).toMatchObject({ value: "Example · trantor browser" });
  await act(async () => { await emit("browser://state", { ...state, title: "", pages: [{ ...state.pages[0], title: "" }] }); });
  expect(calls.filter(c => c.command === "plugin:window|set_title").slice(-1)[0]?.args).toMatchObject({ value: "example.com · trantor browser" });
});
it("measures expanded menus and restores 72 when closed", async () => {
  await mount();
  expect(resized()).toEqual({ project: "trantor", height: 72 });
  await click(button("More"));
  await act(async () => measure());
  expect(resized()).toEqual({ project: "trantor", height: 590 });
  await click(button("More"));
  await act(async () => measure());
  expect(resized()).toEqual({ project: "trantor", height: 72 });
});
it("folds Forward and Inspector into More, shows the host until focused, and retains Put back", async () => {
  vi.stubGlobal("innerWidth", 500);
  await mount();
  expect(button("Forward")).toBeNull(); expect(button("Devices")).toBeNull(); expect(button("Inspect the page")).toBeNull();
  const address = host.querySelector<HTMLInputElement>('input[aria-label="Address"]');
  expect(address?.value).toBe("example.com");
  await act(async () => address?.focus());
  expect(address?.value).toBe("https://example.com/path");
  expect(button("Put back into the Workspace")).toBeNull();
  await click(button("More"));
  const rows = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  expect(rows.some(b => b.textContent === "Put back into the Workspace")).toBe(true);
  expect(rows.some(b => b.textContent === "Inspect the page")).toBe(true);
  expect(rows.some(b => b.textContent?.startsWith("Device emulation"))).toBe(true);
  await click(rows.find(b => b.textContent === "Forward") ?? null);
  expect(calls).toContainEqual({ command: "browser_forward", args: { project: "trantor" } });
});
it("keeps the tab keyboard chords and displays the active preset width", async () => {
  state.emulation = { name: "Desktop", w: 1920, h: 1080, mobile: false };
  await mount(); expect(host.textContent).toContain("1920");
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "t", metaKey: true, bubbles: true })));
  expect(calls).toContainEqual({ command: "browser_new_page", args: { project: "trantor", url: null } });
  await act(async () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true })));
  expect(host.querySelector('[aria-label="Find in page"]')).not.toBeNull();
});
it("shows the failed page and retry in the popped-out browser", async () => {
  await mount();
  const url = "https://missing.invalid/";
  await act(async () => {
    await emit("browser://state", { ...state, url, pages: [{ ...state.pages[0], url, error: { url, reason: "Host not found" } }] });
  });
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Can't find missing.invalid");
  const retry = [...host.querySelectorAll('button')].find(b => b.textContent === "Retry");
  await click(retry ?? null);
  expect(calls).toContainEqual({ command: "browser_navigate", args: { project: "trantor", url } });
});
