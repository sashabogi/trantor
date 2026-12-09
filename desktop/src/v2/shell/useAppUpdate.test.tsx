// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { CHECK_INTERVAL, FOCUS_DEBOUNCE, useAppUpdate } from "./useAppUpdate";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const UPDATE = {
  current: "2.0.0", latest: "2.0.1", tag: "app-v2.0.1", assetName: "Trantor.dmg",
  url: "https://example.test/Trantor.dmg", size: 1, updateAvailable: true,
};

let host: HTMLDivElement;
let root: Root;
let checks = 0;

function Probe() {
  const update = useAppUpdate();
  return <output>{update?.latest ?? ""}</output>;
}

beforeEach(() => {
  vi.useFakeTimers();
  checks = 0;
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => mem.get(key) ?? null,
    setItem: (key: string, value: string) => { mem.set(key, value); },
    removeItem: (key: string) => { mem.delete(key); },
    clear: () => mem.clear(),
    key: () => null,
    length: 0,
  });
  mockIPC(command => {
    if (command === "app_update_check") { checks += 1; return UPDATE; }
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const focus = () => act(async () => { window.dispatchEvent(new Event("focus")); await Promise.resolve(); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

describe("useAppUpdate", () => {
  it("checks at mount and again every 30 minutes (#14806)", async () => {
    expect(CHECK_INTERVAL).toBe(30 * 60 * 1000);
    await act(async () => { root.render(<Probe />); });
    expect(checks).toBe(1);
    expect(host.querySelector("output")?.textContent).toBe("2.0.1");

    await advance(CHECK_INTERVAL - 1);
    expect(checks).toBe(1);
    await advance(1);
    expect(checks).toBe(2);
    await advance(CHECK_INTERVAL);
    expect(checks).toBe(3);
  });

  it("checks when the window regains focus, at most once per 10 minutes (#14806)", async () => {
    expect(FOCUS_DEBOUNCE).toBe(10 * 60 * 1000);
    await act(async () => { root.render(<Probe />); });
    expect(checks).toBe(1);

    await advance(FOCUS_DEBOUNCE - 1);
    await focus();
    expect(checks).toBe(1);

    await advance(1);
    await focus();
    expect(checks).toBe(2);
    await focus();
    expect(checks).toBe(2);
  });

  it("checks when a hidden window becomes visible past the debounce, not while hidden (#14806)", async () => {
    let state: DocumentVisibilityState = "hidden";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => state);
    await act(async () => { root.render(<Probe />); });
    await advance(FOCUS_DEBOUNCE);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(checks).toBe(1);
    state = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(checks).toBe(2);
  });

  it("stops listening once unmounted", async () => {
    await act(async () => { root.render(<Probe />); });
    act(() => root.unmount());
    root = createRoot(host);
    await advance(CHECK_INTERVAL);
    await focus();
    expect(checks).toBe(1);
  });
});
