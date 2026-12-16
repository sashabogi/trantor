// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { BrowserTab } from "./BrowserTab";
import { BROWSER_STATE_EVENT, EMPTY_BROWSER_STATE, type BrowserDevice, type BrowserState } from "./browserModel";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLDivElement;
let current: BrowserState;
const calls = vi.fn();
const visible = vi.fn();
const empty = (project: string): BrowserState => ({ ...EMPTY_BROWSER_STATE, project, url: "https://example.com", active_page: "pg2",
  pages: [{ id: "pg2", url: "https://example.com", title: "Page", loading: false, driver: null }] });
beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v) });
  calls.mockReset(); visible.mockReset(); current = empty("p");
  mockIPC(async (command, args) => {
    if (command === "browser_state") return current;
    if (command === "browser_set_visible") visible(args);
    if (command === "browser_emulate") {
      calls(args);
      // SAFETY: the emulation command takes the project and a validated preset or null.
      const payload = args as { project: string; device: BrowserDevice | null };
      current = { ...current, project: payload.project, emulation: payload.device };
      await emit(BROWSER_STATE_EVENT, current);
    }
    return null;
  }, { shouldMockEvents: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });
const mount = (project = "p", narrow = false) => act(async () => root.render(<BrowserTab key={project} project={project} sidePreview={narrow} onMaximize={() => {}} />));
const button = (label: string) => host.querySelector<HTMLButtonElement>(`[aria-label="Device size"] button[aria-label="${label}"]`)!;
const click = (label: string) => act(async () => button(label).click());
const preset = (name: string) => act(async () => host.querySelector<HTMLButtonElement>(`[role="menuitemradio"][aria-label="${name}"]`)!.click());
const choose = async (group: string, name: string) => { await click(group); await preset(name); };
const reopen = async (project: string) => {
  await act(async () => root.render(null)); current = empty(project); await mount(project);
};
it("uses the existing emulation command for Phone, Tablet and full-width Desktop in the address row", async () => {
  await mount();
  const address = host.querySelector('[aria-label="Address"]')!;
  expect(address.parentElement?.parentElement?.contains(button("Phone"))).toBe(true);
  expect(button("Desktop").getAttribute("aria-pressed")).toBe("true");
  await choose("Phone", "iPhone 15");
  expect(calls).toHaveBeenLastCalledWith({ project: "p", device: { name: "iPhone 15", w: 393, h: 852, mobile: true } });
  expect(button("Phone").getAttribute("aria-pressed")).toBe("true");
  await choose("Tablet", "iPad");
  expect(calls).toHaveBeenLastCalledWith({ project: "p", device: { name: "iPad", w: 820, h: 1180, mobile: true } });
  await click("Desktop");
  expect(calls).toHaveBeenLastCalledWith({ project: "p", device: null });
  expect(button("Desktop").getAttribute("aria-pressed")).toBe("true");
});
it("restores choices per project and keeps Desktop at full width after reopening", async () => {
  await mount(); await choose("Phone", "iPhone 15");
  await reopen("q");
  expect(button("Desktop").getAttribute("aria-pressed")).toBe("true");
  await choose("Tablet", "iPad");
  await reopen("p");
  expect(button("Phone").getAttribute("aria-pressed")).toBe("true");
  await reopen("q");
  expect(button("Tablet").getAttribute("aria-pressed")).toBe("true");
  await click("Desktop"); calls.mockClear(); await reopen("q");
  expect(calls).not.toHaveBeenCalled();
  expect(button("Desktop").getAttribute("aria-pressed")).toBe("true");
});
it("keeps live emulation when remounted and advanced custom controls replace the saved preset", async () => {
  await mount(); await choose("Phone", "iPhone 15");
  await act(async () => root.render(null));
  current = { ...current, emulation: { name: "Custom", w: 500, h: 900, mobile: false } }; calls.mockClear();
  await mount(); expect(calls).not.toHaveBeenCalled();
  const clickText = (label: string) => act(async () => {
    const control = [...host.querySelectorAll("button")].find(b => b.textContent?.startsWith(label));
    if (!control) throw new Error(`Missing ${label}`);
    control.click();
  });
  await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="More"]')!.click());
  await clickText("Device emulation"); await clickText("Laptop");
  expect(current.emulation?.name).toBe("Laptop");
  calls.mockClear(); await reopen("p");
  expect(current.emulation?.name).toBe("Laptop");
});
it("keeps all three icon controls and tooltips available in a narrow browser", async () => {
  await mount("p", true);
  for (const label of ["Desktop", "Tablet", "Phone"]) {
    const control = button(label);
    expect(control.querySelector("svg")).toBeTruthy();
    expect(control.querySelector("span")?.className).toBe("hidden");
    await act(async () => control.focus());
    expect(document.querySelector('[role="tooltip"]')?.textContent).toContain(label);
  }
  await choose("Phone", "iPhone 15"); expect(current.emulation?.w).toBe(393);
});
it("offers the actual phone presets before changing emulation", async () => {
  await mount(); await click("Phone");
  expect(calls).not.toHaveBeenCalled();
  const preset = host.querySelector<HTMLButtonElement>('[role="menuitemradio"][aria-label="iPhone SE"]');
  expect(preset).toBeTruthy();
  await act(async () => preset?.click());
  expect(current.emulation).toEqual({ name: "iPhone SE", w: 375, h: 667, mobile: true });
});

it("lists every requested tablet and phone, hides the native page under the menu, and remembers a custom size", async () => {
  await mount(); await click("Tablet");
  expect(visible).toHaveBeenLastCalledWith({ project: "p", visible: false });
  for (const name of ["iPad", "iPad mini", "iPad Pro 11", "Galaxy Tab S9"]) expect(host.querySelector(`[aria-label="${name}"]`)).toBeTruthy();
  await preset("Galaxy Tab S9");
  await click("Phone");
  for (const name of ["iPhone 15", "iPhone SE", "Pixel 8", "Pixel 8 Pro", "Galaxy S24"]) expect(host.querySelector(`[aria-label="${name}"]`)).toBeTruthy();
  await act(async () => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(b => b.textContent === "Custom W x H…")!.click());
  const input = async (label: string, value: string) => act(async () => {
    const element = host.querySelector<HTMLInputElement>(`[aria-label="Custom ${label}"]`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await input("width", "420"); await input("height", "880");
  await act(async () => host.querySelector('form[aria-label="Custom device size"]')!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(current.emulation).toEqual({ name: "Custom", w: 420, h: 880, mobile: false });
  await reopen("p");
  expect(current.emulation).toEqual({ name: "Custom", w: 420, h: 880, mobile: false });
});
