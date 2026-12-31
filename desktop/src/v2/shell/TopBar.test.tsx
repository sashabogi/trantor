// @vitest-environment happy-dom
// The project switcher filters by name, walks the filtered list with the arrows and opens on Enter (#14268).
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PlansBar, type PlansBarProps } from "./BottomBar";
import { shellProjectHue } from "./ProjectFrame";
import { TopBar, filterProjects } from "./TopBar";
import { POLICY_DEFAULTS, type GitPolicyState } from "../gitPolicy";
import { takeSettingsSection } from "./settingsIntent";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

let host: HTMLDivElement;
let root: Root;
const onProject = vi.fn();
const PROJECTS = ["alpha", "Beta-Store", "gamma", "betamax"];

function mount() {
  act(() => root.render(<TopBar projects={PROJECTS} project="alpha" onProject={onProject} mode="orchestrator" onMode={vi.fn()}
    onSearch={vi.fn()} needsYou={0} me="me" onNavigate={vi.fn()} onStartProject={vi.fn()} />));
  act(() => { host.querySelector<HTMLButtonElement>('button[title="Switch project"]')!.click(); });
}
const field = () => document.querySelector<HTMLInputElement>('input[aria-label="Find a project"]')!;
const type = (value: string) => act(() => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field(), value);
  field().dispatchEvent(new Event("input", { bubbles: true }));
});
const key = (k: string) => act(() => { field().dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); });
const items = () => [...document.querySelectorAll('[role^="menuitem"]')].map(o => o.textContent ?? "");

beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); onProject.mockClear(); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe("project switcher search", () => {
  it("filters case-insensitively by substring", () => {
    expect(filterProjects(PROJECTS, "BETA")).toEqual(["Beta-Store", "betamax"]);
    mount();
    expect(document.activeElement).toBe(field());
    type("ETA");
    expect(items()).toEqual(["Start a project⌘N", "BSBeta-Store", "BEbetamax"]);
  });

  it("says so when nothing matches", () => {
    mount();
    type("zzz");
    expect(document.body.textContent).toContain("No project matches");
    key("Enter");
    expect(onProject).not.toHaveBeenCalled();
  });

  it("moves with the arrow keys and opens the highlighted project on Enter", () => {
    mount();
    type("beta");
    key("ArrowDown");
    key("Enter");
    expect(onProject).toHaveBeenCalledWith("betamax");
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it("wraps upward from the first match", () => {
    mount();
    type("beta");
    key("ArrowUp");
    key("Enter");
    expect(onProject).toHaveBeenCalledWith("betamax");
  });

  it("closes on Escape", () => {
    mount();
    act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});

// #14588: the native title row and the app's top bar are one 44px row.
describe("the title row", () => {
  const onMode = vi.fn();
  const onNavigate = vi.fn();
  const render = (width: number) => {
    vi.stubGlobal("innerWidth", width);
    act(() => root.render(<TopBar projects={PROJECTS} project="alpha" onProject={onProject} mode="orchestrator" onMode={onMode}
      onSearch={vi.fn()} needsYou={2} me="me" onNavigate={onNavigate} onStartProject={vi.fn()} />));
  };
  const row = () => host.querySelector<HTMLElement>("header[data-title-row]")!;
  const names = () => [...row().querySelectorAll("button")].map(b => b.getAttribute("aria-label") ?? (b.textContent || b.title));
  afterEach(() => { vi.unstubAllGlobals(); onMode.mockClear(); onNavigate.mockClear(); });

  it("is 44px, leaves room for the traffic lights and orders the controls like the artboard", () => {
    render(1280);
    expect(row().className).toContain("h-[44px]");
    expect(row().style.paddingLeft).toBe("94px");
    expect(names()).toEqual(["ALalpha", "Orchestrator", "Mixed", "Developer", "Search",
      "No source control column on this screen", "No bottom panel on this screen", "No chat column on this screen",
      "Notifications, 2 need you", "Settings", "Account: me"]);
    expect(row().querySelector("[data-project-menu]")?.getAttribute("title")).toBe("Switch project");
  });

  it("marks the row and its empty gaps as drag regions, never a control", () => {
    render(1280);
    expect(row().hasAttribute("data-tauri-drag-region")).toBe(true);
    expect(row().querySelector("[data-drag-gap]")?.hasAttribute("data-tauri-drag-region")).toBe(true);
    const buttons = [...row().querySelectorAll("button")];
    expect(buttons.length).toBeGreaterThan(8);
    for (const b of buttons) {
      expect(b.closest("[data-tauri-drag-region]")).not.toBeNull();
      expect(b.hasAttribute("data-tauri-drag-region"), b.getAttribute("aria-label") ?? "").toBe(false);
      for (const inner of b.querySelectorAll("*")) expect(inner.hasAttribute("data-tauri-drag-region")).toBe(false);
    }
  });

  it("opens Settings from the gear", () => {
    render(1280);
    act(() => { row().querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click(); });
    expect(onNavigate).toHaveBeenCalledWith("settings");
  });

  it("shows the effective policy beside the mode and opens Source control settings", () => {
    const policy: GitPolicyState = { mode: "orchestrator", overrides: { orchestrator: { land: "click" } },
      effective: { ...POLICY_DEFAULTS.orchestrator, land: "click" }, source: "hub", revision: 2 };
    const at = (width: number) => {
      vi.stubGlobal("innerWidth", width);
      act(() => root.render(<TopBar projects={PROJECTS} project="alpha" onProject={onProject} mode="orchestrator" policy={policy} onMode={onMode}
        onSearch={vi.fn()} needsYou={2} me="me" onNavigate={onNavigate} onStartProject={vi.fn()} />));
      act(() => { window.dispatchEvent(new Event("resize")); });
      return row().querySelector<HTMLButtonElement>("[data-effective-policy]")!;
    };
    let line = at(1440);
    expect(line.textContent).toContain("land: Your click");
    expect(line.textContent).toContain("push: Autonomy");
    // at the 1280px default the line takes its short form so search keeps its budget; the full text stays in the label
    line = at(1280);
    expect(line.textContent).toBe("L:Your click P:Autonomy I:Auto");
    expect(line.getAttribute("aria-label")).toContain("land: Your click");
    act(() => { line.click(); });
    expect(onNavigate).toHaveBeenCalledWith("settings");
    expect(takeSettingsSection()).toBe("source");
  });

  it("folds the mode segment into a labelled current-mode menu below 1100px", () => {
    render(1000);
    expect(row().querySelector('[role="group"][aria-label="Mode"]')).toBeNull();
    const menu = row().querySelector<HTMLButtonElement>('button[aria-label="Mode: Orchestrator"]')!;
    expect(menu.textContent).toContain("Orchestrator");
    act(() => { menu.click(); });
    const items = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"][aria-label="Mode"] [role^="menuitem"]')];
    expect(items.map(i => i.textContent)).toEqual(["Orchestrator", "Mixed", "Developer"]);
    expect(document.querySelector('[role="menu"][aria-label="Mode"] [aria-disabled="true"]')).toBeNull();
    act(() => { items[2].click(); });
    expect(onMode).toHaveBeenCalledWith("developer");
    // search keeps its full launcher until the next fold
    expect(row().querySelector('button[aria-label="Search"]')?.textContent).toContain("Search alpha");
  });

  it("compacts search to an icon below 900px and keeps the bell, panels and account", () => {
    render(800);
    const search = row().querySelector<HTMLButtonElement>('button[aria-label="Search"]')!;
    expect(search.textContent).toBe("");
    expect(search.title).toContain("⌘K");
    for (const name of ["Notifications, 2 need you", "Settings", "Account: me"]) expect(row().querySelector(`button[aria-label="${name}"]`), name).not.toBeNull();
    expect(row().querySelectorAll('[role="group"][aria-label="Panel toggles"] button')).toHaveLength(3);
  });

  it("follows the window as it narrows", () => {
    render(1280);
    expect(row().querySelector('[role="group"][aria-label="Mode"]')).not.toBeNull();
    act(() => { vi.stubGlobal("innerWidth", 1000); window.dispatchEvent(new Event("resize")); });
    expect(row().querySelector('button[aria-label="Mode: Orchestrator"]')).not.toBeNull();
  });
});

describe("settings update dot (#14797)", () => {
  const settings = () => host.querySelector<HTMLButtonElement>('button[aria-label^="Settings"]')!;
  const render = (updateVersion: string | null, onNavigate = vi.fn()) => act(() => root.render(
    <TopBar projects={PROJECTS} project="alpha" onProject={onProject} mode="orchestrator" onMode={vi.fn()}
      onSearch={vi.fn()} needsYou={0} me="me" onNavigate={onNavigate} onStartProject={vi.fn()} updateVersion={updateVersion} />));

  it("marks Settings only while an update is pending and opens General on click", () => {
    render(null);
    expect(settings().querySelector("[data-update-dot]")).toBeNull();
    expect(settings().getAttribute("aria-label")).toBe("Settings");
    const onNavigate = vi.fn();
    render("2.1.58", onNavigate);
    expect(settings().querySelector("[data-update-dot]")).not.toBeNull();
    expect(settings().getAttribute("aria-label")).toBe("Settings, Trantor v2.1.58 is available");
    act(() => settings().click());
    expect(takeSettingsSection()).toBe("general");
    expect(onNavigate).toHaveBeenCalledWith("settings");
  });
});


describe("truthful shell metrics", () => {
  const now = Date.now();
  const renderBar = (overrides: Partial<PlansBarProps> = {}) => act(() => root.render(<PlansBar report={null} failure={null} refreshError={null} machines={null}
    spinning={false} onRefresh={vi.fn()} onOpenUsage={vi.fn()} {...overrides} />));
  const machine = (ts: number, cpuPct = 23, memTotal = 16 * 2 ** 30) => ({ machine: "linuxbox", ts, cpuPct, memUsed: 8 * 2 ** 30, memTotal });
  const openMachines = () => {
    if (!host.querySelector('[data-popover="machines"]')) {
      act(() => { (host.querySelector<HTMLButtonElement>("[data-bar-machine]") ?? host.querySelector<HTMLButtonElement>("[data-bar-hosts]"))?.click(); });
    }
  };
  const expandMachine = (name: string) => {
    const btn = host.querySelector<HTMLButtonElement>(`[data-machine-row="${name}"] button`);
    if (btn && btn.getAttribute("aria-expanded") !== "true") act(() => { btn.click(); });
  };
  it("labels absent telemetry without drawing invented history", () => {
    renderBar();
    openMachines();
    expect(host.querySelector('[data-popover="machines"]')?.textContent).toContain("Machine telemetry unavailable");
    expect(host.querySelector("polyline")).toBeNull();
    renderBar({ machines: { machines: [machine(now, Number.NaN, 0)], staleAfterMs: 90000 } });
    expect(host.querySelector('[data-machine-row="linuxbox"]')?.textContent).toContain("unavailable load · mem unavailable");
    expect(host.querySelector("polyline")).toBeNull();
  });
  it("graphs only distinct timestamped heartbeats, preserves overload and labels memory in GiB", () => {
    renderBar({ machines: { machines: [machine(now)], staleAfterMs: 90000 } });
    openMachines();
    expandMachine("linuxbox");
    expect(host.textContent).toContain("History unavailable");
    expect(host.textContent).toContain("8.0 of 16.0 GiB");
    renderBar({ machines: { machines: [machine(now)], staleAfterMs: 90000 } });
    expect(host.querySelector("polyline")).toBeNull();
    renderBar({ machines: { machines: [machine(now + 30000, 140)], staleAfterMs: 90000 } });
    expect(host.textContent).toContain("140% load");
    expect(host.querySelector('svg[aria-label*="load history"]')?.getAttribute("aria-label")).toContain("23%, 140%");
    expect(host.querySelector("polyline")?.getAttribute("points")?.split(" ")).toHaveLength(2);
  });
  it("retains stale values as offline rather than manufacturing a fresh sample", () => {
    renderBar({ machines: { machines: [machine(now - 120000)], staleAfterMs: 90000 } });
    expect(host.querySelector('[data-bar-machine="linuxbox"]')?.textContent).toContain("offline");
    openMachines();
    expandMachine("linuxbox");
    expect(host.querySelector("polyline")).toBeNull();
  });
  it("uses the provider's actual used percentage for its bar", () => {
    renderBar({ report: { ts: now, stale: false, lowCount: 0, entries: [{ provider: "codex", kind: "quota", ok: true, low: false, remainingPct: 80 }] } });
    const fill = host.querySelector<HTMLElement>('[data-bar-meter="codex"] > span');
    expect(fill?.style.width).toBe("20%");
  });
  it("keeps project hues stable, excludes status hues and preserves overrides", () => {
    expect(shellProjectHue("trantor")).toBe("var(--v2-project-hue-1)");
    expect(shellProjectHue("alpha")).toBe(shellProjectHue("alpha"));
    expect(shellProjectHue("alpha", "var(--custom-hue)")).toBe("var(--custom-hue)");
    const allowed = [1, 3, 4, 7, 8, 9, 10, 11].map(n => `var(--v2-project-hue-${n})`);
    for (let i = 0; i < 80; i++) expect(allowed).toContain(shellProjectHue(`project-${i}`));
  });
});
