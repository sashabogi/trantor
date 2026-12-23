// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { useShellData } from "./useShellData";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LOCAL = "http://127.0.0.1:4477";
const PINNED = "https://hub.example.com";
const EMPTY = JSON.stringify({ messages: [], tasks: [], peers: [], proposals: [], holds: [], tickets: [], filings: [] });
let host: HTMLDivElement;
let root: Root;
let asked: string[];
let lookup: () => Promise<string>;
let shown = "";

function Shell() {
  shown = useShellData("alpha").client.baseUrl;
  return null;
}
beforeEach(() => {
  vi.useFakeTimers();
  asked = [];
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  mockWindows("main");
  mockIPC((command, raw) => {
    const args = Object.fromEntries(Object.entries(raw ?? {}));
    if (command === "known_projects") return ["alpha"];
    if (command === "hub_for_project") return lookup();
    if (command === "identity_name") return "owner";
    if (command === "orchestrator_states") return {};
    if (command === "start_stream") asked.push(String(args.base));
    if (command === "hub_request") { asked.push(String(args.base)); return { status: 200, body: EMPTY }; }
    return null;
  }, { shouldMockEvents: true });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});
const mount = () => act(async () => root.render(<Shell />));

it("asks no hub at all until the project's own hub is known (#16514)", async () => {
  let answer!: (hub: string) => void;
  lookup = () => new Promise(resolve => { answer = resolve; });
  await mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  expect(asked).toEqual([]);
  await act(async () => answer(PINNED));
  expect(shown).toBe(PINNED);
  expect(asked).toContain(PINNED);
  expect(asked.every(base => base === PINNED)).toBe(true);
});

it("looks again when the first lookup fails, and never settles on 127.0.0.1", async () => {
  let tries = 0;
  lookup = async () => { if (++tries === 1) throw new Error("not ready"); return PINNED; };
  await mount();
  expect(shown).not.toBe(LOCAL);
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(shown).toBe(PINNED);
  expect(asked).not.toContain(LOCAL);
});

it("drops a stale local address when the window comes to the front", async () => {
  let pin = LOCAL;
  lookup = async () => pin;
  await mount();
  expect(shown).toBe(LOCAL);
  pin = PINNED;
  await act(async () => { await emit(TauriEvent.WINDOW_FOCUS); });
  expect(shown).toBe(PINNED);
});
