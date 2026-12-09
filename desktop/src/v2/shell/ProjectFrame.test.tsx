// @vitest-environment happy-dom
// #14591 drill: the lens tab row from artboard 29 section A — the shared Tabs with
// manual activation and scroll controls when the tabs do not fit.
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../shared/api/client";
import { ProjectFrame } from "./ProjectFrame";
import { isLensScreen, type LensScreen } from "../routes";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let client: HubClient;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(3_600_000);
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  mockIPC((command) => {
    if (command === "ci_status") return JSON.stringify({ sha: "abcdef", tag: "app-v2", hasRemote: true, localCheckout: true, tagPublishedAt: "1970-01-01T00:00:00Z", ci: { state: "green", url: "https://github.com/test/actions/runs/1" } });
    if (command === "git_panel") return JSON.stringify({ branch: "main", upstream: "origin/main", ahead: 0, behind: 0, status: [], counts: [], log: [] });
    return null;
  });
  client = new HubClient("http://hub", async args => {
    const path = args.path.split("?")[0];
    const body = path === "/phases" ? { brief: "Project", phases: [] }
      : path === "/peers" ? { peers: [] }
      : path === "/telemetry/turns" ? { rows: [] }
      : path === "/tasks" ? { tasks: [] } : path === "/proposals" ? { proposals: [] } : { holds: [] };
    return { status: 200, body: JSON.stringify(body) };
  });
  vi.spyOn(client, "streamEvents").mockImplementation(() => () => undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => { root.unmount(); });
  host.remove(); clearMocks(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers();
});

/** Applies every navigation, so arrow keys visibly move the selection like ShellV2 would. */
function Harness({ lens }: { lens: LensScreen }) {
  const [current, setCurrent] = useState<LensScreen>(lens);
  return <ProjectFrame client={client} project="trantor" lens={current} onNavigate={s => { if (isLensScreen(s)) setCurrent(s); }}><div>Body</div></ProjectFrame>;
}

const mount = (lens: LensScreen) => act(async () => { root.render(<Harness lens={lens} />); });
const tablist = () => host.querySelector<HTMLDivElement>('[role="tablist"][aria-label="Lenses"]')!;
const tabs = () => [...host.querySelectorAll<HTMLButtonElement>('[role="tablist"][aria-label="Lenses"] [role="tab"]')];
const labels = () => tabs().map(t => t.textContent?.replace(/\d+$/, ""));
const active = () => tabs().find(t => t.getAttribute("aria-selected") === "true") ?? null;
const press = (el: Element, key: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });

it("draws the lens row with the shared Tabs: icons beside labels, one selected tab, one tab stop", async () => {
  await mount("board");
  const list = tablist();
  expect(list.className).toContain("overflow-x-auto");
  const band = list.parentElement!;
  expect(band.className).toContain("v2-tabs");
  expect(band.className).toContain("v2-lens-bar");
  expect(labels()).toEqual(["Workspace", "Graph", "Board", "Feed", "Bus"]);
  for (const t of tabs()) expect(t.querySelector("svg"), "icons stay beside the labels").not.toBeNull();
  const on = active();
  expect(on?.textContent).toContain("Board");
  expect(on?.parentElement?.getAttribute("data-active")).toBe("true");
  expect(on?.getAttribute("tabindex")).toBe("0");
  const off = tabs().find(t => t.textContent === "Workspace")!;
  expect(off.getAttribute("aria-selected")).toBe("false");
  expect(off.parentElement?.getAttribute("data-active")).toBeNull();
  expect(off.getAttribute("tabindex")).toBe("-1");
});

// UI-STANDARD: lenses use manual activation; arrows move focus and Enter or Space selects.
it("arrow keys move the focus without selecting, Enter selects, and both wrap at the ends", async () => {
  await mount("workspace");
  const first = tabs().find(t => t.textContent === "Workspace")!;
  await act(async () => { first.focus(); });
  expect(document.activeElement?.textContent).toBe("Workspace");
  await press(first, "ArrowRight");
  expect(document.activeElement?.textContent).toBe("Graph");
  expect(active()?.textContent).toContain("Workspace");
  await press(document.activeElement!, "Enter");
  expect(active()?.textContent).toContain("Graph");
  await press(document.activeElement!, "ArrowRight");
  await press(document.activeElement!, "ArrowLeft");
  expect(document.activeElement?.textContent).toBe("Graph");
  await press(tabs().find(t => t.textContent === "Workspace")!, "ArrowLeft");
  expect(document.activeElement?.textContent).toBe("Bus");
  await press(document.activeElement!, "Enter");
  expect(active()?.textContent).toContain("Bus");
});

// #14619: Developer keeps the same five lenses in the same order; there is no Code lens to put first.
it("keeps the one lens order in Developer with no header band above the row", async () => {
  vi.stubGlobal("localStorage", { getItem: (k: string) => (k === "trantor.v2.mode" ? "developer" : null), setItem: () => undefined, removeItem: () => undefined });
  await mount("workspace");
  expect(labels()).toEqual(["Workspace", "Graph", "Board", "Feed", "Bus"]);
  expect(active()?.textContent).toContain("Workspace");
  expect(host.querySelector('[aria-label="Project overview"]')).toBeNull();
  expect(host.querySelector("h1")).toBeNull();
});

it("offers scroll buttons and an all-lenses list only when the tabs do not fit", async () => {
  const observers: Array<() => void> = [];
  vi.stubGlobal("ResizeObserver", class { constructor(cb: () => void) { observers.push(cb); } observe() {} disconnect() {} unobserve() {} });
  await mount("workspace");
  const fire = () => act(async () => { observers.forEach(cb => cb()); });
  expect(host.querySelector('button[aria-label="Scroll tabs right"]')).toBeNull();
  const list = tablist();
  Object.defineProperty(list, "scrollWidth", { configurable: true, value: 900 });
  Object.defineProperty(list, "clientWidth", { configurable: true, value: 400 });
  await fire();
  expect(host.querySelector('button[aria-label="Scroll tabs right"]')).not.toBeNull();
  expect(host.querySelector('select[aria-label="All Lenses"]')).not.toBeNull();
  Object.defineProperty(list, "clientWidth", { configurable: true, value: 900 });
  await fire();
  expect(host.querySelector('button[aria-label="Scroll tabs right"]')).toBeNull();
});
