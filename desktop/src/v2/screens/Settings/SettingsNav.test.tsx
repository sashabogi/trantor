// @vitest-environment happy-dom
// #18502: one line and one icon per page, a number on Machines, and the matching settings while searching.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { useNotReady } from "../../../features/machines/useNotReady";
import { filterSections, MAX_HITS, SECTIONS, settingHits } from "./sections";
import { SettingsNav, type SettingsNavProps } from "./SettingsNav";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); });
const show = (props: Partial<SettingsNavProps> = {}) => act(() => root.render(
  <SettingsNav sections={SECTIONS} active="general" query="" onQuery={() => {}} onPick={() => {}} {...props} />));
const row = (id: string) => host.querySelector<HTMLElement>(`[data-section="${id}"]`)!;

it("gives every page an icon and its name only", () => {
  show();
  for (const section of SECTIONS) {
    expect(row(section.id).querySelectorAll("svg"), section.id).toHaveLength(1);
    expect(row(section.id).textContent, section.id).toBe(section.label);
    expect(row(section.id).title).toBe(section.desc);
  }
});

it("shows how many machines are not ready, and nothing when all are", () => {
  show({ notReady: 2 });
  expect(row("machines").querySelector("[data-not-ready]")?.textContent).toBe("2");
  show({ notReady: 0 });
  expect(host.querySelector("[data-not-ready]")).toBeNull();
});

it("lists the matching settings under their page and picks that one", () => {
  const onPick = vi.fn();
  const query = "handoff";
  show({ query, sections: filterSections(query), onPick });
  const hits = settingHits("sessions", query);
  expect(hits.length).toBeGreaterThan(0);
  expect(hits.length).toBeLessThanOrEqual(MAX_HITS);
  const button = host.querySelector<HTMLButtonElement>(`[data-setting-hit="${hits[0].key}"]`)!;
  expect(button.textContent).toBe(hits[0].label);
  expect(button.querySelector("mark")?.textContent?.toLowerCase()).toBe(query);
  act(() => button.click());
  expect(onPick).toHaveBeenCalledWith("sessions", hits[0].key);
  show();
  expect(host.querySelector("[data-setting-hit]")).toBeNull();
});

it("counts the machines that answered and still need something", async () => {
  const machine = (label: string, answering: boolean, ready: boolean) => ({ ok: true, label, answering, ready, projects: [], agents: [], missing: [] });
  const shows = [machine("a", true, false), machine("b", true, true), machine("c", false, false)];
  mockIPC((_cmd, payload) => {
    // SAFETY: only the machine commands run here, and each carries its arguments.
    const [, verb, label] = (payload as { args: string[] }).args;
    return JSON.stringify(verb === "list" ? { ok: true, local: "here", machines: ["here", "a", "b", "c"].map(name => ({ label: name, name, ssh: "" })) } : shows.find(one => one.label === label));
  });
  function Count() { return <p>{useNotReady(false)[0]}</p>; }
  await act(async () => { root.render(<Count />); await new Promise(resolve => setTimeout(resolve, 20)); });
  expect(host.textContent).toBe("1");
});
