// @vitest-environment happy-dom
// #17761: the microphone and camera question, the live Stop, macOS's own no and the remembered sites.
// The states have the field names the Rust core serializes (types.rs).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { BrowserBar } from "./BrowserBar";
import { BrowserTab } from "./BrowserTab";
import { EMPTY_BROWSER_STATE, type BrowserPage, type BrowserPermission, type BrowserState } from "./browserModel";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
globalThis.ResizeObserver = class { observe(): void {} unobserve(): void {} disconnect(): void {} };

const MIC = { microphone: true, camera: false };
const page = (over: Partial<BrowserPage>): BrowserPage =>
  ({ id: "pg1", url: "https://meet.example.com/room", title: "Room", loading: false, driver: null, ...over });
const state = (over: Partial<BrowserState>): BrowserState =>
  ({ ...EMPTY_BROWSER_STATE, project: "trantor", url: "https://meet.example.com/room", pages: [page({})], active_page: "pg1", ...over });
const ASK = { project: "trantor", id: "d1", session: "", label: "", host: "meet.example.com", kind: "microphone" as const };

let host: HTMLDivElement;
let root: Root;
let sent: { command: string; args: unknown }[];
let cur: BrowserState;
let permissions: BrowserPermission[];
beforeEach(() => {
  sent = [];
  permissions = [];
  mockIPC(async (command, args) => {
    sent.push({ command, args });
    if (command === "browser_state" || command === "browser_open") return cur;
    if (command === "browser_permissions") return permissions;
    if (command === "browser_steps") return [];
    return null;
  }, { shouldMockEvents: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); clearMocks(); vi.restoreAllMocks(); });

const mount = async (first: BrowserState) => {
  cur = first;
  await act(async () => { root.render(<BrowserTab project="trantor" onMaximize={() => {}} />); });
};
const change = async (next: BrowserState) => { cur = next; await act(async () => { await emit("browser://state", next); }); };
const press = (name: string) => act(async () => {
  const found = [...host.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === name || b.textContent === name);
  if (!found) throw new Error(`no button ${name}`);
  found.click();
});
/** A person's click: only the browser itself can mark an event as trusted. */
const pressTrusted = (name: string) => act(async () => {
  const found = [...host.querySelectorAll("button")].find(b => b.textContent === name);
  if (!found) throw new Error(`no button ${name}`);
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "isTrusted", { value: true });
  found.dispatchEvent(event);
});
const args = (command: string) => sent.filter(c => c.command === command).map(c => c.args);
const label = (name: string) => host.querySelector(`[aria-label="${name}"]`);

it.each([["Allow once", "once"], ["Allow this site", "site"], ["Not now", "deny"]])("%s answers the site's question", async (name, choice) => {
  await mount(state({ device_ask: ASK }));
  expect(host.textContent).toContain("meet.example.com wants to use your microphone");
  await pressTrusted(name);
  expect(args("browser_answer")).toEqual([{ project: "trantor", id: "d1", choice }]);
  await change(state({}));
  expect(host.textContent).not.toContain("wants to use");
});

it("a scripted click cannot allow anything, only refuse", async () => {
  await mount(state({ device_ask: ASK }));
  await press("Allow once");
  await press("Allow this site");
  expect(args("browser_answer")).toEqual([]);
  await press("Not now");
  expect(args("browser_answer")).toEqual([{ project: "trantor", id: "d1", choice: "deny" }]);
});

it("reports each question once, after it was drawn", async () => {
  const frames: FrameRequestCallback[] = [];
  vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(f => frames.push(f));
  const draw = () => act(async () => { for (const f of frames.splice(0)) f(0); });
  await mount(state({ device_ask: ASK }));
  await draw();
  expect(args("browser_device_shown")).toEqual([]);
  await draw();
  await change(state({ device_ask: { ...ASK }, title: "again" }));
  await draw(); await draw();
  expect(args("browser_device_shown")).toEqual([{ id: "d1" }]);
});

it("names the devices, and an embedded site together with its page", async () => {
  await mount(state({ device_ask: { ...ASK, kind: "camera", host: "calls.test", page_host: "meet.example.com" } }));
  expect(host.textContent).toContain("calls.test inside meet.example.com wants to use your camera");
  await change(state({ device_ask: { ...ASK, kind: "camera_microphone" } }));
  expect(host.textContent).toContain("meet.example.com wants to use your camera and microphone");
});

it("keeps an agent's question open when the site's is answered", async () => {
  await mount(state({ device_ask: ASK }));
  await act(async () => { await emit("browser://ask", { project: "trantor", id: "a1", session: "s1", label: "codex-8", host: "b.test" }); });
  await press("Not now");
  expect(args("browser_answer")).toEqual([{ project: "trantor", id: "d1", choice: "deny" }]);
  await change(state({}));
  expect(host.textContent).toContain("codex-8 wants to open b.test");
});

it("shows what is listening in the toolbar and its tab, and Stop ends that page", async () => {
  const other = page({ id: "pg2", url: "https://b.test/" });
  await mount(state({ pages: [page({}), other] }));
  expect(label("Stop the microphone")).toBeNull();
  await change(state({ pages: [page({ capture: MIC }), other], active_page: "pg2", url: "https://b.test/" }));
  expect(host.querySelectorAll('[role="tab"] [aria-label="Using your microphone"]')).toHaveLength(1);
  expect(label("Stop the microphone")?.getAttribute("title")).toBe("meet.example.com is using your microphone");
  await press("Stop the microphone");
  expect(args("browser_capture_stop")).toEqual([{ project: "trantor", page: "pg1" }]);
  await change(state({ pages: [page({ capture: { microphone: true, camera: true } }), other] }));
  expect(label("Stop the camera and microphone")).not.toBeNull();
  await change(state({ pages: [page({ capture: null }), other] }));
  expect(host.querySelector('[aria-label^="Stop the"]')).toBeNull();
});

it("says when macOS itself refuses, opens the right pane and can be put away", async () => {
  await mount(state({ device_denied: MIC }));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("macOS does not let Trantor use your microphone");
  expect(host.textContent).not.toContain("Open camera settings");
  await press("Open microphone settings");
  expect(args("browser_device_settings")).toEqual([{ device: "microphone" }]);
  await press("Dismiss");
  expect(args("browser_device_dismiss")).toEqual([{ project: "trantor" }]);
});

it("lists a site's devices next to the agents' hosts and takes back only the one picked", async () => {
  permissions = [
    { host: "meet.example.com", rule: "site" },
    { host: "meet.example.com", rule: "site", device: "microphone" },
    { host: "calls.test", rule: "site", device: "camera", page_host: "meet.example.com" },
  ];
  await mount(state({}));
  await press("More");
  await act(async () => { [...host.querySelectorAll("button")].find(b => b.textContent?.startsWith("Site permissions"))?.click(); });
  expect(host.textContent).toContain("may use your microphone");
  expect(host.textContent).toContain("calls.test inside meet.example.com");
  const revoke = [...host.querySelectorAll("button")].filter(b => b.textContent === "Revoke");
  expect(revoke).toHaveLength(3);
  await act(async () => { revoke[1].click(); });
  await act(async () => { [...host.querySelectorAll("button")].filter(b => b.textContent === "Revoke")[2].click(); });
  expect(args("browser_device_revoke")).toEqual([
    { project: "trantor", host: "meet.example.com", pageHost: null, device: "microphone" },
    { project: "trantor", host: "calls.test", pageHost: "meet.example.com", device: "camera" },
  ]);
  expect(args("browser_permission_revoke")).toEqual([]);
});

it("the pop-out window asks and stops too", async () => {
  mockWindows("browser-project");
  cur = state({ popped_out: true, device_ask: ASK, pages: [page({ capture: { microphone: false, camera: true } })] });
  await act(async () => { root.render(<BrowserBar project="trantor" />); });
  await pressTrusted("Allow once");
  await press("Stop the camera");
  expect(args("browser_answer")).toEqual([{ project: "trantor", id: "d1", choice: "once" }]);
  expect(args("browser_capture_stop")).toEqual([{ project: "trantor", page: "pg1" }]);
});
