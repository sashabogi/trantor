// @vitest-environment happy-dom
// #14591 drill: the lens tab row from artboard 29 section A — a 44px band of its own with
// body-contrast labels, a filled bold active tab over an accent underline, arrow keys that move
// the selection, and a fade when the tabs do not fit.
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

it("draws the lens row as its own 44px band: body-contrast labels, filled bold active tab with the accent underline", async () => {
  await mount("board");
  const list = tablist();
  expect(list.className).toContain("h-11");
  expect(list.className).toContain("overflow-x-auto");
  const band = list.parentElement!;
  expect(band.className).toContain("bg-[var(--v2-panel-2)]");
  expect(band.className).toContain("border-[var(--v2-edge-2)]");
  expect(labels()).toEqual(["Workspace", "Graph", "Board", "Feed", "Bus"]);
  for (const t of tabs()) {
    expect(t.querySelector("svg"), "icons stay beside the labels").not.toBeNull();
    expect(t.className).toContain("whitespace-nowrap");
    expect(t.className).toContain("shrink-0");
  }
  const on = active();
  expect(on?.textContent).toContain("Board");
  expect(on?.className).toContain("bg-[var(--v2-hover)]");
  expect(on?.className).toContain("font-semibold");
  expect(on?.className).toContain("text-[var(--v2-text)]");
  expect(on?.className).toContain("shadow-[inset_0_-2px_0_var(--v2-accent)]");
  expect(on?.getAttribute("tabindex")).toBe("0");
  const off = tabs().find(t => t.textContent === "Workspace")!;
  expect(off.className).toContain("text-[var(--v2-text-2)]");
  expect(off.className).not.toContain("text-[var(--v2-muted)]");
  expect(off.className).not.toContain("font-semibold");
  expect(off.getAttribute("tabindex")).toBe("-1");
});

it("arrow keys move the selection and the focus, wrapping at both ends", async () => {
  await mount("workspace");
  const first = tabs().find(t => t.textContent === "Workspace")!;
  await act(async () => { first.focus(); });
  expect(document.activeElement?.textContent).toBe("Workspace");
  await press(first, "ArrowRight");
  expect(active()?.textContent).toContain("Graph");
  expect(document.activeElement?.textContent).toBe("Graph");
  await press(document.activeElement!, "ArrowRight");
  expect(active()?.textContent).toContain("Board");
  await press(document.activeElement!, "ArrowLeft");
  expect(active()?.textContent).toContain("Graph");
  await press(tabs().find(t => t.textContent === "Workspace")!, "ArrowLeft");
  expect(active()?.textContent).toContain("Bus");
  expect(document.activeElement?.textContent).toBe("Bus");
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

it("shows the right-edge fade only when the tabs do not fit, and drops it at the end", async () => {
  await mount("workspace");
  expect(host.querySelector("[data-lens-overflow]")).toBeNull();
  const list = tablist();
  Object.defineProperty(list, "scrollWidth", { configurable: true, value: 900 });
  Object.defineProperty(list, "clientWidth", { configurable: true, value: 400 });
  await act(async () => { window.dispatchEvent(new Event("resize")); });
  expect(host.querySelector("[data-lens-overflow]")).not.toBeNull();
  Object.defineProperty(list, "scrollLeft", { configurable: true, value: 500 });
  await act(async () => { list.dispatchEvent(new Event("scroll")); });
  expect(host.querySelector("[data-lens-overflow]")).toBeNull();
});
