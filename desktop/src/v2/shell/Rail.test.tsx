// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Rail, type RailProps } from "./Rail";
import { openSettingsAt, takeSettingsSection } from "./settingsIntent";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => mem.get(key) ?? null,
    setItem: (key: string, value: string) => { mem.set(key, value); },
    removeItem: (key: string) => { mem.delete(key); },
    clear: () => mem.clear(),
    key: () => null,
    length: 0,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = (overrides: Partial<RailProps> = {}) => act(() => root.render(<Rail
  screen="dashboard" project="trantor" live={["trantor"]} unread={0} needsYou={0} update={null} onNavigate={() => {}} {...overrides}
/>));
const nav = () => host.querySelector<HTMLElement>('nav[aria-label="Primary"]');
const toggle = () => act(() => host.querySelector<HTMLButtonElement>('button[aria-label$="the sidebar"]')?.click());

describe("Rail", () => {
  it("renders the unchanged icon-only rail when collapsed", () => {
    mount();
    expect(nav()?.dataset.expanded).toBe("false");
    expect(nav()?.className).toContain("w-[58px]");
    expect(nav()?.textContent).not.toContain("Dashboard");
    expect(host.querySelector('button[aria-label="Dashboard"]')?.getAttribute("title")).toBe("Dashboard");
    expect(host.querySelector('button[aria-label="Expand the sidebar"]')?.getAttribute("title")).toBe("Expand the sidebar");
  });

  it("reads the stored expanded choice on the first render", () => {
    localStorage.setItem("trantor.v2.rail.expanded", "true");
    mount();
    expect(nav()?.dataset.expanded).toBe("true");
    expect(nav()?.className).toContain("w-[200px]");
    expect(nav()?.textContent).toContain("Dashboard");
    expect(nav()?.textContent).toContain("trantor");
    expect(host.querySelector('button[aria-label="Dashboard"]')?.hasAttribute("title")).toBe(false);
    expect(host.querySelector('button[aria-label="Collapse the sidebar"]')).not.toBeNull();
  });

  it("toggles both states and stores the choice", () => {
    mount();
    toggle();
    expect(nav()?.dataset.expanded).toBe("true");
    expect(localStorage.getItem("trantor.v2.rail.expanded")).toBe("true");
    toggle();
    expect(nav()?.dataset.expanded).toBe("false");
    expect(localStorage.getItem("trantor.v2.rail.expanded")).toBe("false");
  });

  // #14581: the collapse affordance is the #14512 panel-toggle at the rail's top-left — same
  // primitive as the top-right cluster, shaded = open — and the bottom text row is gone.
  it("collapses from a panel-toggle at the top of the rail, with no bottom text row", () => {
    mount();
    const button = host.querySelector<HTMLButtonElement>('nav[aria-label="Primary"] > button.v2-panel-toggle');
    expect(button).toBe(nav()?.firstElementChild);
    expect(button?.compareDocumentPosition(host.querySelector('button[aria-label="Dashboard"]')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(button?.dataset.side).toBe("left");
    expect(button?.dataset.open).toBe("false");
    expect(button?.getAttribute("aria-pressed")).toBe("false");
    expect(button?.getAttribute("aria-label")).toBe("Expand the sidebar");
    act(() => button?.click());
    expect(button?.dataset.open).toBe("true");
    expect(button?.getAttribute("aria-pressed")).toBe("true");
    expect(button?.getAttribute("aria-label")).toBe("Collapse the sidebar");
    expect(button?.querySelector("svg .v2-pt-shade")).not.toBeNull();
    expect(button?.querySelector("svg .v2-pt-divider")).not.toBeNull();
    expect(nav()?.dataset.expanded).toBe("true");
    expect(nav()?.textContent).not.toContain("Collapse the sidebar");
    expect(nav()?.lastElementChild?.tagName).toBe("DIV");
    expect(nav()?.lastElementChild?.querySelector('button[aria-label="Settings"]')).not.toBeNull();
  });

  // #14070: Developer starts on icons whatever Orchestrator stored, keeps its own choice, and opens a project on Code.
  it("keeps a separate choice per mode and opens a project on the mode's lens", () => {
    localStorage.setItem("trantor.v2.rail.expanded", "true");
    localStorage.setItem("trantor.v2.mode", "developer");
    const onNavigate = vi.fn();
    mount({ onNavigate });
    expect(nav()?.dataset.expanded).toBe("false");
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="trantor"]')?.click());
    expect(onNavigate).toHaveBeenCalledWith("code", "trantor");
    toggle();
    expect(localStorage.getItem("trantor.v2.rail.expanded.developer")).toBe("true");
    expect(localStorage.getItem("trantor.v2.rail.expanded")).toBe("true");
  });

  it("keeps the Inbox count and needs-you dot visible in both states", () => {
    mount({ unread: 7, needsYou: 2 });
    expect(host.querySelector('button[aria-label="Inbox, 7 unread"] [data-badge]')?.textContent).toBe("7");
    expect(host.querySelector('[data-dot="needs-you"]')).not.toBeNull();
    toggle();
    expect(host.querySelector('button[aria-label="Inbox, 7 unread"] [data-badge]')?.textContent).toBe("7");
    expect(host.querySelector('button[aria-label="trantor"] > [data-dot="needs-you"]')).not.toBeNull();
    expect(host.querySelector('[data-project-tile="trantor"] [data-dot="needs-you"]')).toBeNull();
  });

  it("shows the update entry above Settings only when a release is available", () => {
    const onNavigate = vi.fn();
    const update = { current: "2.0.0", latest: "2.0.1", tag: "app-v2.0.1", assetName: "Trantor.dmg", url: "https://example.test/Trantor.dmg", size: 1 };
    mount({ onNavigate });
    expect(host.querySelector('button[aria-label="Update v2.0.1"]')).toBeNull();
    mount({ onNavigate, update: { ...update, updateAvailable: false } });
    expect(host.querySelector('button[aria-label="Update v2.0.1"]')).toBeNull();

    mount({ onNavigate, update: { ...update, updateAvailable: true } });
    const button = host.querySelector<HTMLButtonElement>('button[aria-label="Update v2.0.1"]');
    expect(button?.getAttribute("title")).toBe("Update v2.0.1");
    expect(button?.querySelector("svg")).not.toBeNull();
    expect(button?.nextElementSibling).toBe(host.querySelector('button[aria-label="Settings"]'));
    act(() => button?.click());
    expect(onNavigate).toHaveBeenCalledWith("settings");
    expect(takeSettingsSection()).toBe("general");

    toggle();
    expect(host.querySelector('button[aria-label="Update v2.0.1"]')?.textContent).toBe("Update v2.0.1");
  });
});

it("navigates to Settings when a banner requests Accounts", () => {
  const onNavigate = vi.fn();
  mount({ onNavigate });
  act(() => openSettingsAt("accounts"));
  expect(onNavigate).toHaveBeenCalledWith("settings");
  expect(takeSettingsSection()).toBe("accounts");
});

it("lists every project in separate groups and keeps navigation outside the scroll area", () => {
  const projects = Array.from({ length: 12 }, (_, i) => `project-${i}`);
  const onWake = vi.fn();
  mount({ projects, project: projects[11], live: [projects[0]], screen: "workspace", onWake });
  const active = host.querySelector('section[aria-label="Active now"]');
  const inactive = host.querySelector('section[aria-label="Projects"]');
  expect(active?.querySelectorAll("[data-project-tile]")).toHaveLength(1);
  expect(inactive?.querySelectorAll("[data-project-tile]")).toHaveLength(11);
  expect(active?.querySelector("[data-dot]")).not.toBeNull();
  expect(active?.querySelector('button[aria-label^="Start"]')).toBeNull();
  expect(inactive?.querySelector('button[aria-current="page"]')?.getAttribute("aria-label")).toBe("project-11, open");
  act(() => inactive?.querySelector<HTMLButtonElement>('button[aria-label="Start project-11"]')?.click());
  expect(onWake).toHaveBeenCalledWith("project-11");
  const scroll = host.querySelector("[data-project-list]");
  expect(scroll?.className).toContain("overflow-y-auto");
  expect(scroll?.contains(host.querySelector('button[aria-label="Settings"]'))).toBe(false);
  expect(scroll?.contains(host.querySelector('button[aria-label="Dashboard"]'))).toBe(false);
  toggle();
  expect(active?.textContent).toContain("Active now");
  expect(inactive?.textContent).toContain("Projects");
});

it("keeps Start visible on expanded project rows and reveals it on collapsed hover or focus", () => {
  mount({ projects: ["alpha", "beta"], live: [], onWake: vi.fn() });
  const starts = () => [...host.querySelectorAll('section[aria-label="Projects"] button[aria-label^="Start"]')];
  expect(starts()).toHaveLength(3);
  for (const button of starts()) expect(button.classList.contains("opacity-0")).toBe(true);
  toggle();
  for (const button of starts()) {
    expect(button.classList.contains("opacity-0")).toBe(false);
    expect(button.classList.contains("opacity-60")).toBe(true);
    expect(button.classList.contains("group-hover:opacity-100")).toBe(true);
  }
});
