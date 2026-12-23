// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { emit } from "@tauri-apps/api/event";
import { HubClient } from "../../../shared/api/client";
import { BrowserTab } from "./BrowserTab";
import { BROWSER_STATE_EVENT, EMPTY_BROWSER_STATE, type BrowserState } from "./browserModel";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root, host: HTMLDivElement;
let finishRead: (state: BrowserState) => void;
let refuseStart = false;
const calls = vi.fn();
const draft = vi.fn();
const client = new HubClient("http://hub.test");
const pages = [1, 2, 3].map(n => ({ id: `pg${n}`, url: `https://claude.ai/artifacts/${n}`, title: `Artifact ${n}`, loading: false, driver: null }));
const state = (n: number): BrowserState => ({ ...EMPTY_BROWSER_STATE, project: "p", active_page: `pg${n}`, url: pages[n - 1].url, pages });
const capture = { url: pages[1].url, html: "<button>Save</button>", css: {}, source: null, path: "/tmp/shot.png", truncated: false };
beforeEach(() => {
  vi.useFakeTimers();
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v) });
  refuseStart = false;
  calls.mockReset(); draft.mockReset();
  mockIPC((command, args) => {
    if (command === "browser_state") return new Promise<BrowserState>(resolve => { finishRead = resolve; });
    if (command === "browser_design_mode") {
      calls(args);
      // SAFETY: browser_design_mode sends an explicit page and action in this fixture.
      const payload = args as { page: string; action: string };
      if (payload.page === "pg1" || (refuseStart && payload.action === "start")) throw new Error("no page pg1 in this project's browser");
      return payload.action === "capture" ? capture : null;
    }
    return null;
  }, { shouldMockEvents: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});
const mount = () => act(async () => root.render(<BrowserTab client={client} project="p" onMaximize={() => {}} onDesignDraft={draft} />));
const click = (label: string) => act(async () => {
  const button = [...host.querySelectorAll("button")].find(b => b.textContent === label);
  if (!button) throw new Error(`Missing ${label}`);
  button.click();
});
it("keeps the visible second tab when a stale pg1 read arrives, then captures into chat", async () => {
  await mount();
  await act(async () => { await emit(BROWSER_STATE_EVENT, state(2)); finishRead(state(1)); });
  const address = host.querySelector<HTMLInputElement>('[aria-label="Address"]')!;
  expect(address.value).toBe(pages[1].url);
  const row = address.parentElement!.parentElement!;
  expect(row.textContent).toContain("Design Mode");
  expect(host.querySelector('[role="status"]')).toBeNull();
  await click("Design Mode");
  expect(calls).toHaveBeenCalledWith({ project: "p", page: "pg2", action: "start" });
  expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(row.contains(host.querySelector('[role="status"]'))).toBe(false);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await click("Send to chat");
  expect(draft).toHaveBeenCalledWith(capture, "");
  await act(async () => { await emit(BROWSER_STATE_EVENT, state(3)); });
  expect(calls).toHaveBeenCalledWith({ project: "p", page: "pg2", action: "stop" });
  expect(calls).toHaveBeenCalledWith({ project: "p", page: "pg3", action: "start" });
  await click("Design Mode");
  expect(host.querySelector('[role="status"]')).toBeNull();
});
it("shows one error line in place of the hint and clears it on retry", async () => {
  await mount(); await act(async () => finishRead(state(1)));
  await click("Design Mode");
  expect(host.querySelectorAll('[role="status"]')).toHaveLength(1);
  expect(host.textContent).toContain("Design Mode could not start: Error: no page pg1");
  expect(host.textContent).not.toContain("Hover an element");
  await click("Design Mode");
  expect(host.querySelector('[role="status"]')).toBeNull();
  await act(async () => { await emit(BROWSER_STATE_EVENT, state(2)); });
  await click("Design Mode");
  expect(host.textContent).not.toContain("could not start");
  expect(host.textContent).toContain("Hover an element");
});
it("waits for a page that is not loaded yet instead of asking for it (#16690)", async () => {
  await mount();
  const asleep = state(2);
  await act(async () => { finishRead({ ...asleep, pages: asleep.pages.map(page => ({ ...page, restored: true })) }); });
  await click("Design Mode");
  expect(calls).not.toHaveBeenCalled();
  expect(host.querySelector('[role="status"]')?.textContent).toBe("Design Mode starts when the page is showing.");
  await act(async () => { await emit(BROWSER_STATE_EVENT, state(2)); });
  expect(calls).toHaveBeenCalledWith({ project: "p", page: "pg2", action: "start" });
  expect(host.textContent).toContain("Hover an element");
});
it("takes its error away once the same page starts the picker (#16690)", async () => {
  await mount(); await act(async () => finishRead(state(2)));
  refuseStart = true;
  await click("Design Mode");
  expect(host.textContent).toContain("Design Mode could not start");
  refuseStart = false;
  const loading = state(2);
  await act(async () => { await emit(BROWSER_STATE_EVENT, { ...loading, pages: loading.pages.map(page => ({ ...page, loading: true })) }); });
  await act(async () => { await emit(BROWSER_STATE_EVENT, state(2)); });
  expect(host.textContent).not.toContain("could not start");
  expect(host.textContent).toContain("Hover an element");
});
