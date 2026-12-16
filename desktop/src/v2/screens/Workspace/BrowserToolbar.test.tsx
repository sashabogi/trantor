// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { BrowserToolbar } from "./BrowserToolbar";
import { EMPTY_BROWSER_STATE } from "./browserModel";
import { useBrowser } from "./useBrowser";

// SAFETY: React's test flag enables act for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLDivElement;
let width: number;
let observers: (() => void)[];
const calls = vi.fn(), home = vi.fn(), design = vi.fn(), close = vi.fn();
function Harness() {
  const browser = useBrowser("toolbar-test");
  return <BrowserToolbar browser={browser} onHome={home} onClose={close}
    designToggle={<button type="button" onClick={design}>Design Mode</button>} />;
}
beforeEach(() => {
  width = 900; observers = [];
  calls.mockClear(); home.mockClear(); design.mockClear(); close.mockClear();
  mockIPC((command, args) => {
    calls(command, args);
    if (command === "browser_state") return { ...EMPTY_BROWSER_STATE, project: "toolbar-test", url: "https://example.com/", can_forward: true };
    return null;
  }, { shouldMockEvents: true });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { observers.push(callback); }
    observe() {} disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: width, bottom: 40, width, height: 40, toJSON: () => ({}),
  }));
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});
const button = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
const more = () => act(async () => button("More").click());
const action = (label: string) => act(async () => {
  const target = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"], [role="group"] button')].find(b => b.textContent === label);
  expect(target, label).toBeTruthy(); target?.click();
});
it("keeps 160px for address text while a resized toolbar moves secondary actions into More", async () => {
  await act(async () => root.render(<Harness />));
  const input = host.querySelector<HTMLInputElement>('[aria-label="Address"]')!;
  expect(input.style.minWidth).toBe("160px");
  expect(button("Inspect the page")).toBeTruthy();
  await act(async () => { width = 800; observers.forEach(update => update()); });
  expect(host.querySelector('[data-browser-toolbar]')?.getAttribute("data-toolbar-layout")).toBe("compact");
  await act(async () => { width = 320; observers.forEach(update => update()); });
  const row = host.querySelector('[data-browser-toolbar]')!;
  expect(row.getAttribute("data-toolbar-layout")).toBe("compact");
  expect([...row.querySelectorAll('button')].map(b => b.getAttribute("aria-label"))).toEqual(["Back", "Reload", "More"]);
  expect(input.parentElement?.style.minWidth).toBe("202px");
  for (const label of ["Side browser", "Wide browser", "Close browser", "Desktop", "Tablet", "Phone"]) expect(button(label)).toBeTruthy();
  await more(); await action("Forward");
  expect(calls).toHaveBeenCalledWith("browser_forward", { project: "toolbar-test" });
  await more(); await action("Inspect the page");
  expect(calls).toHaveBeenCalledWith("browser_inspect", { project: "toolbar-test" });
  await more(); await action("Project sites and recent pages"); expect(home).toHaveBeenCalledOnce();
  await more(); await action("Pop out into its own window");
  expect(calls).toHaveBeenCalledWith("browser_pop_out", { project: "toolbar-test" });
  await more(); await action("Design Mode"); expect(design).toHaveBeenCalledOnce();
  await more();
  await act(async () => { width = 900; observers.forEach(update => update()); });
  expect(row.getAttribute("data-toolbar-layout")).toBe("full");
  expect(row.querySelector('[aria-label="Inspect the page"]')).toBeTruthy();
  expect(input.style.minWidth).toBe("160px");
});
