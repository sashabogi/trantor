// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GeneralPage } from "../screens/Settings/GeneralPages";
import { LEARNING_RAIL_KEY } from "./learningPreference";
import { Rail, type RailProps } from "./Rail";
import { openSettingsAt, takeSettingsSection } from "./settingsIntent";
import { OPEN_KEY, pickMark } from "./openProjects";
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
  screen="dashboard" project="trantor" live={["trantor"]} needsYou={0} update={null} onNavigate={() => {}} {...overrides}
/>));
const nav = () => host.querySelector<HTMLElement>('nav[aria-label="Primary"]');
const toggle = () => act(() => host.querySelector<HTMLButtonElement>('button[aria-label$="the sidebar"]')?.click());

describe("Rail", () => {
  it("shows a project that cannot reach its API as waiting, with the words as its tooltip (#18736)", () => {
    act(() => localStorage.setItem("trantor.v2.rail.open", JSON.stringify(["trantor", "other"])));
    const retry = { cause: "connection", attempt: 6, of: 10 } as const;
    mount({ projects: ["trantor", "other"], live: ["trantor", "other"], states: { trantor: "working", other: "working" }, retries: { trantor: retry } });
    const row = (p: string) => host.querySelector(`[data-open-project="${p}"]`);
    expect(row("trantor")?.querySelector("[data-mark]")?.getAttribute("data-mark")).toBe("waiting");
    expect(row("trantor")?.querySelector("button")?.title).toBe("trantor, No connection to Claude. Trying again, 6 of 10.");
    expect(row("other")?.querySelector("[data-mark]")?.getAttribute("data-mark")).toBe("working");
    mount({ projects: ["trantor"], live: ["trantor"], states: { trantor: "idle" }, retries: { trantor: retry } });
    expect(row("trantor")?.querySelector("[data-mark]")?.getAttribute("data-mark") ?? "idle").toBe("idle");
  });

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

  // #14581 + #14589: the collapse affordance is the #14512 panel-toggle, now at the rail's top right,
  // and the bottom text row is gone.
  it("collapses from a panel-toggle at the rail's top right, with no bottom text row", () => {
    mount();
    const head = host.querySelector<HTMLElement>('nav[aria-label="Primary"] > [data-rail-head]');
    expect(head).toBe(nav()?.firstElementChild);
    const button = head?.querySelector<HTMLButtonElement>("button.v2-panel-toggle");
    expect(button?.compareDocumentPosition(host.querySelector('button[aria-label="Dashboard"]')!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(button?.dataset.side).toBe("left");
    expect(button?.dataset.open).toBe("false");
    expect(button?.getAttribute("aria-pressed")).toBe("false");
    expect(button?.getAttribute("aria-label")).toBe("Expand the sidebar");
    act(() => button?.click());
    expect(head?.className).toContain("justify-end");
    expect(button?.dataset.open).toBe("true");
    expect(button?.getAttribute("aria-pressed")).toBe("true");
    expect(button?.getAttribute("aria-label")).toBe("Collapse the sidebar");
    expect(button?.querySelector("svg .v2-pt-shade")).not.toBeNull();
    expect(button?.querySelector("svg .v2-pt-divider")).not.toBeNull();
    expect(nav()?.dataset.expanded).toBe("true");
    expect(nav()?.textContent).not.toContain("Collapse the sidebar");
    expect(nav()?.lastElementChild?.querySelector('button[aria-label="Extensions"]')).not.toBeNull();
  });

  // #14070: Developer starts on icons whatever Orchestrator stored, keeps its own choice; #14619: it opens a project on the Workspace.
  it("keeps a separate choice per mode and opens a project on the mode's lens", () => {
    localStorage.setItem("trantor.v2.rail.expanded", "true");
    localStorage.setItem("trantor.v2.mode", "developer");
    const onNavigate = vi.fn();
    mount({ onNavigate });
    expect(nav()?.dataset.expanded).toBe("false");
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="trantor"]')?.click());
    expect(onNavigate).toHaveBeenCalledWith("workspace", "trantor");
    toggle();
    expect(localStorage.getItem("trantor.v2.rail.expanded.developer")).toBe("true");
    expect(localStorage.getItem("trantor.v2.rail.expanded")).toBe("true");
  });

  it("keeps the Inbox count and a project's decisions badge visible in both states", () => {
    mount({ needsYou: 7, decisionsFor: p => (p === "trantor" ? 2 : 0) });
    expect(host.querySelector('button[aria-label="Inbox, 7 need you"] [data-badge]')?.textContent).toBe("7");
    expect(host.querySelector('[data-open-project="trantor"] [data-mark="decisions"]')?.textContent).toBe("2");
    toggle();
    expect(host.querySelector('button[aria-label="Inbox, 7 need you"] [data-badge]')?.textContent).toBe("7");
    expect(host.querySelector('[data-open-project="trantor"] [data-mark="decisions"]')?.textContent).toBe("2");
  });

  it("shows the update entry last in the bottom group only when a release is available", () => {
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
    expect(button?.nextElementSibling).toBeNull();
    expect(button?.previousElementSibling).toBe(host.querySelector('button[aria-label="Extensions"]'));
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

const rowNames = () => [...host.querySelectorAll<HTMLElement>("[data-open-project]")].map(r => r.dataset.openProject);
const mark = (p: string) => host.querySelector<HTMLElement>(`[data-open-project="${p}"] [data-mark]`);

describe("Open projects (#14589)", () => {
  it("seeds from the live orchestrators plus the active project, in one list", () => {
    mount({ projects: ["alpha", "beta", "gamma", "trantor"], project: "gamma", live: ["beta", "trantor"] });
    expect(host.querySelector('section[aria-label="Active now"]')).toBeNull();
    expect(host.querySelector('section[aria-label="Open projects"]')).not.toBeNull();
    expect(rowNames()).toEqual(["beta", "trantor", "gamma"]);
    expect(JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]")).toEqual(["beta", "trantor", "gamma"]);
  });

  it("keeps the stored order across state changes and a re-mount with an older hub", () => {
    const projects = ["alpha", "beta", "gamma", "trantor"];
    mount({ projects, project: "trantor", live: ["trantor"] });
    mount({ projects, project: "gamma", live: ["trantor"], screen: "workspace" });
    mount({ projects, project: "alpha", live: ["trantor"], screen: "workspace" });
    expect(rowNames()).toEqual(["trantor", "gamma", "alpha"]);
    // State changes never reorder: alpha going live, trantor stopping.
    mount({ projects, project: "alpha", live: ["alpha"], screen: "workspace" });
    expect(rowNames()).toEqual(["trantor", "gamma", "alpha"]);
    act(() => root.unmount());
    root = createRoot(host);
    mount({ projects, project: "alpha", live: [], screen: "workspace" });
    expect(rowNames()).toEqual(["trantor", "gamma", "alpha"]);
  });

  it("opens All projects from the + beside the heading and keeps All projects as the list's last row", () => {
    localStorage.setItem("trantor.v2.rail.expanded", "true");
    const onNavigate = vi.fn();
    mount({ onNavigate });
    expect(nav()?.textContent).toContain("Open projects");
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Open a project"]')?.click());
    expect(onNavigate).toHaveBeenCalledWith("projects");
    const section = host.querySelector('section[aria-label="Open projects"]');
    expect(section?.lastElementChild?.getAttribute("aria-label")).toBe("All projects");
  });

  it("closes a row without stopping anything, and hands the active project to the next open one", () => {
    localStorage.setItem(OPEN_KEY, JSON.stringify(["alpha", "beta", "gamma"]));
    localStorage.setItem("trantor.v2.rail.expanded", "true");
    const onNavigate = vi.fn();
    const onWake = vi.fn();
    const invoke = vi.fn();
    vi.stubGlobal("__TAURI_INTERNALS__", { invoke });
    mount({ projects: ["alpha", "beta", "gamma"], project: "beta", live: ["alpha", "beta"], screen: "workspace", onNavigate, onWake });
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Close beta"]')?.click());
    expect(rowNames()).toEqual(["alpha", "gamma"]);
    expect(onNavigate).toHaveBeenCalledWith("workspace", "gamma");
    expect(onWake).not.toHaveBeenCalled();
    // Only setting reads and logo hub lookups are allowed; closing must not stop or write.
    const allowedReads = ["config_command", "hub_for_project"];
    expect(invoke.mock.calls.filter(([command]) => !allowedReads.includes(command))).toEqual([]);
    expect(JSON.parse(localStorage.getItem(OPEN_KEY) ?? "[]")).toEqual(["alpha", "gamma"]);
  });

  it("offers Close, Close others, Start and Reveal on right-click", () => {
    localStorage.setItem(OPEN_KEY, JSON.stringify(["alpha", "beta", "gamma"]));
    const onWake = vi.fn();
    mount({ projects: ["alpha", "beta", "gamma"], project: "alpha", live: ["alpha"], onWake });
    const row = host.querySelector('[data-open-project="gamma"]');
    const items = () => [...host.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Actions for gamma"] [role="menuitem"]')];
    act(() => { row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 30, clientY: 200 })); });
    expect(items().map(b => b.textContent)).toEqual(["Close", "Close others", "Start the orchestrator", "Reveal in Finder"]);
    act(() => items()[2].click());
    expect(onWake).toHaveBeenCalledWith("gamma");
    act(() => { row?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true })); });
    act(() => items()[1].click());
    expect(rowNames()).toEqual(["gamma"]);
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });

  it("shows exactly one mark per row by precedence, collapsed and expanded", () => {
    localStorage.setItem(OPEN_KEY, JSON.stringify(["alpha", "beta", "gamma"]));
    mount({ projects: ["alpha", "beta", "gamma"], project: "alpha", live: ["alpha", "beta"], decisionsFor: p => (p === "alpha" ? 3 : 0) });
    const check = () => {
      for (const p of ["alpha", "beta", "gamma"]) expect(host.querySelectorAll(`[data-open-project="${p}"] [data-mark]`).length).toBeLessThanOrEqual(1);
      expect(mark("alpha")?.dataset.mark).toBe("decisions");
      expect(mark("alpha")?.textContent).toBe("3");
      expect(mark("beta")?.dataset.mark).toBe("live");
    };
    // Collapsed (the default): a stopped project is a dimmed tile with no corner dot.
    check();
    expect(mark("gamma")).toBeNull();
    expect(host.querySelector('[data-open-project="gamma"] > button')?.getAttribute("title")).toBe("gamma, Stopped");
    expect(host.querySelector('[data-open-project="alpha"] > button')?.getAttribute("title")).toBe("alpha, 3 decisions");
    toggle();
    check();
    expect(mark("gamma")?.dataset.mark).toBe("stopped");
  });

  it("keeps Dashboard and Inbox above the list, the other fleet screens below, outside the scroll area", () => {
    const projects = Array.from({ length: 12 }, (_, i) => `project-${i}`);
    localStorage.setItem(OPEN_KEY, JSON.stringify(projects));
    mount({ projects, project: projects[11], live: [projects[0]], screen: "workspace", onWake: vi.fn() });
    const scroll = host.querySelector("[data-project-list]")!;
    expect(scroll.className).toContain("overflow-y-auto");
    expect(scroll.querySelectorAll("[data-project-tile]")).toHaveLength(12);
    expect(scroll.querySelector('button[aria-current="page"]')?.getAttribute("aria-label")).toBe("project-11, open");
    const top = host.querySelector('[data-fleet="top"]')!;
    const bottom = host.querySelector('[data-fleet="bottom"]')!;
    expect([...top.querySelectorAll("button")].map(b => b.getAttribute("aria-label"))).toEqual(["Dashboard", "Inbox"]);
    expect([...bottom.querySelectorAll("button")].map(b => b.getAttribute("aria-label"))).toEqual(["Learning", "Messages", "Agents", "Usage and costs", "Extensions"]);
    // #14588: Settings moved to the title row's gear
    expect(host.querySelector('nav button[aria-label="Settings"]')).toBeNull();
    expect(top.compareDocumentPosition(scroll)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(scroll.compareDocumentPosition(bottom)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    for (const el of [top, bottom]) expect(scroll.contains(el)).toBe(false);
  });

  it("keeps Start on stopped rows only and expanded actions visible at rest", () => {
    mount({ projects: ["alpha", "beta"], project: "alpha", live: ["beta"], onWake: vi.fn() });
    const starts = () => [...host.querySelectorAll('[data-open-project] button[aria-label^="Start"]')].map(b => b.getAttribute("aria-label"));
    expect(starts()).toEqual(["Start alpha"]);
    toggle();
    expect(starts()).toEqual(["Start alpha"]);
    expect(host.querySelector('[data-open-project="alpha"] [data-row-actions]')?.className).not.toContain("opacity-0");
  });
});

describe("pickMark", () => {
  it("follows needs you > failed > working > done-not-seen > idle > stopped", () => {
    expect(pickMark({ decisions: 2, live: true, failed: true, working: true, doneUnseen: true })).toEqual({ kind: "decisions", count: 2 });
    expect(pickMark({ decisions: 0, live: true, failed: true, working: true }).kind).toBe("failed");
    expect(pickMark({ decisions: 0, live: true, working: true, doneUnseen: true }).kind).toBe("working");
    expect(pickMark({ decisions: 0, live: true, working: false, doneUnseen: true }).kind).toBe("done");
    expect(pickMark({ decisions: 0, live: true, working: false }).kind).toBe("idle");
    expect(pickMark({ decisions: 0, live: true }).kind).toBe("live");
    expect(pickMark({ decisions: 0, live: false }).kind).toBe("stopped");
  });
});


it("keeps eight projects reachable in collapsed and expanded rails without changing identity", () => {
  const projects = Array.from({ length: 8 }, (_, i) => `project-${i}`);
  const navigate = vi.fn();
  mount({ screen: "workspace", project: projects[0], projects, live: projects, onNavigate: navigate });
  for (const expanded of [false, true]) {
    expect(nav()?.dataset.expanded).toBe(String(expanded));
    for (const project of projects) {
      const button = host.querySelector<HTMLButtonElement>(`[data-open-project="${project}"] > button`)!;
      expect(button).not.toBeNull();
      act(() => button.click()); expect(navigate).toHaveBeenLastCalledWith("workspace", project);
    }
    expect(host.querySelector('[aria-current="page"][aria-label="project-0, open"]')?.className).toContain("v2-project-selected");
    if (!expanded) toggle();
  }
});


it("opens Learning and applies its persisted General setting to the rail immediately", () => {
  const navigate = vi.fn();
  act(() => root.render(<><Rail screen="learning" project="trantor" live={[]} needsYou={0} update={null} onNavigate={navigate} /><GeneralPage query="Learning" /></>));
  const learning = host.querySelector<HTMLButtonElement>('button[aria-label="Learning"]');
  expect(learning?.getAttribute("aria-current")).toBe("page");
  act(() => learning?.click());
  expect(navigate).toHaveBeenCalledWith("learning");
  const setting = host.querySelector<HTMLButtonElement>('[role="switch"]');
  expect(setting?.getAttribute("aria-checked")).toBe("true");
  act(() => setting?.click());
  expect(localStorage.getItem(LEARNING_RAIL_KEY)).toBe("false");
  expect(host.querySelector('button[aria-label="Learning"]')).toBeNull();
  mount();
  expect(host.querySelector('button[aria-label="Learning"]')).toBeNull();
});


describe("project activity order (#18365)", () => {
  const projects = ["alpha", "beta", "gamma", "trantor"];
  const show = (activeAt: Record<string, number>) => mount({ projects, live: projects, activeAt });
  const list = () => host.querySelector<HTMLElement>("[data-project-list]")!;
  const pointer = (type: string) => act(() => list().dispatchEvent(new MouseEvent(type, { bubbles: true })));

  it("sorts by real activity, ties by name, with unknown stamps last in stored order", () => {
    localStorage.setItem(OPEN_KEY, JSON.stringify(["trantor", "gamma", "beta", "alpha"]));
    show({ alpha: 20, beta: 30 });
    expect(rowNames()).toEqual(["beta", "alpha", "trantor", "gamma"]);
    show({ alpha: 30, beta: 30, gamma: 0 });
    expect(rowNames()).toEqual(["alpha", "beta", "gamma", "trantor"]);
    show({});
    expect(rowNames()).toEqual(["trantor", "gamma", "beta", "alpha"]);
  });

  it("holds rows under the pointer and settles to the latest activity on leaving", () => {
    show({ alpha: 30, beta: 20, gamma: 10, trantor: 0 });
    pointer("pointerover");
    show({ alpha: 30, beta: 40, gamma: 10, trantor: 0 });
    expect(rowNames()).toEqual(projects);
    pointer("pointerout");
    expect(rowNames()).toEqual(["beta", "alpha", "gamma", "trantor"]);
  });

  it("keeps the order while focus remains inside, even after the pointer leaves", () => {
    show({ alpha: 30, beta: 20, gamma: 10, trantor: 0 });
    pointer("pointerover");
    const a = host.querySelector<HTMLButtonElement>('[data-open-project="alpha"] button')!;
    const b = host.querySelector<HTMLButtonElement>('[data-open-project="beta"] button')!;
    act(() => a.focus());
    pointer("pointerout");
    show({ alpha: 30, beta: 40, gamma: 10, trantor: 0 });
    act(() => b.focus());
    expect(rowNames()).toEqual(projects);
    act(() => host.querySelector<HTMLButtonElement>('button[aria-label="Dashboard"]')!.focus());
    expect(rowNames()).toEqual(["beta", "alpha", "gamma", "trantor"]);
  });
});
