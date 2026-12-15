// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FleetSettings } from "./FleetSettings";
import { filterSections } from "./sections";
import { FLEET_PREFERENCES_KEY } from "../../shell/fleetPreferences";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
let host: HTMLDivElement;
let root: Root;
let storage: Map<string, string>;
beforeEach(() => {
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
const mount = () => act(() => root.render(<FleetSettings />));
const toggle = (label: string) => host.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;

it("saves both defaults independently and restores them on mount", () => {
  mount();
  act(() => toggle("Adapt the top bar to the current screen").click());
  act(() => toggle("Open Agents on all projects").click());
  expect(JSON.parse(storage.get(FLEET_PREFERENCES_KEY)!)).toEqual({ adaptTopBar: false, allProjectsRoster: false, projectsInNewWindows: false });
  act(() => root.render(null));
  mount();
  expect(toggle("Adapt the top bar to the current screen").getAttribute("aria-checked")).toBe("false");
  expect(toggle("Open Agents on all projects").getAttribute("aria-checked")).toBe("false");
});

it("uses fleet defaults for malformed storage and reports save failures", () => {
  storage.set(FLEET_PREFERENCES_KEY, "{");
  mount();
  expect(toggle("Open Agents on all projects").getAttribute("aria-checked")).toBe("true");
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("blocked"); } });
  act(() => toggle("Open Agents on all projects").click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("Could not save");
  expect(toggle("Open Agents on all projects").getAttribute("aria-checked")).toBe("true");
});

it("finds the controls through Settings search", () => {
  for (const query of ["fleet", "top bar", "roster", "project picker"]) {
    expect(filterSections(query).map(section => section.id)).toContain("general");
  }
});
