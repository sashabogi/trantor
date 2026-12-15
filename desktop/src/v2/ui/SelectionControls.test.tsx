// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChipMenu } from "./ComposerMenu";
import { Seg } from "./Seg";
import { InteractiveChip } from "./InteractiveChip";
import { DialRow } from "../screens/Settings/DialRow";
import { SettingsNav } from "../screens/Settings/SettingsNav";
import { SECTIONS } from "../screens/Settings/sections";
import { InboxFilters } from "../screens/Inbox/Filters";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

it.each([false, true])("selected segments keep their own icon without a completion check (fill=%s)", fill => {
  const change = vi.fn();
  act(() => root.render(<Seg label="Mode" value="one" fill={fill} onChange={change} options={[
    { value: "one", label: "One", icon: <span data-mode-icon /> }, { value: "two", label: "Two" },
  ]} />));
  const selected = host.querySelector('[aria-pressed="true"]')!;
  expect(selected.querySelector(".lucide-check")).toBeNull();
  expect(selected.querySelector("[data-mode-icon]")).not.toBeNull();
  act(() => host.querySelectorAll("button")[1].click());
  expect(change).toHaveBeenCalledWith("two");
});

it.each(["filter", "radio"] as const)("%s chips express selection without a check", mode => {
  act(() => root.render(<InteractiveChip mode={mode} selected>Working</InteractiveChip>));
  expect(host.querySelector(".lucide-check")).toBeNull();
  expect(host.querySelector("button")?.getAttribute("data-selected")).toBe("true");
});

it("Settings switch uses the row title once and keeps its action", () => {
  const pick = vi.fn();
  act(() => root.render(<DialRow label="Publish usage" why="Share usage" choices={[{ value: "off", label: "Off" }, { value: "on", label: "On" }]} value="on" changed={false} onPick={pick} />));
  const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(host.textContent?.match(/Publish usage/g)).toHaveLength(1);
  expect(document.getElementById(toggle.getAttribute("aria-labelledby") ?? "")?.textContent).toBe("Publish usage");
  expect(toggle.className).not.toContain("border-[var(--v2-control-edge)]");
  act(() => toggle.click()); expect(pick).toHaveBeenCalledWith("off");
});

it("Settings and Inbox navigation share selection without completion checks", () => {
  act(() => root.render(<><SettingsNav sections={SECTIONS} active="general" query="" onQuery={() => {}} onPick={() => {}} />
    <InboxFilters items={[]} settled={new Set()} filter="needs" project="" onFilter={() => {}} onProject={() => {}} onMessages={() => {}} /></>));
  const selected = [...host.querySelectorAll('[aria-current="page"], [aria-pressed="true"]')];
  expect(selected).toHaveLength(2);
  for (const row of selected) {
    expect(row.querySelector(".lucide-check")).toBeNull();
    expect(row.classList.contains("v2-nav-row")).toBe(true);
  }
});

it("passive composer metadata is borderless while menu triggers stay interactive", () => {
  act(() => root.render(<><ChipMenu group="model" label="Model" title="Model" chip="Not reported" menuLabel="Model" />
    <ChipMenu group="agent" label="Agent" title="Agent" chip="Seat" menuLabel="Agent">{() => <span>Choices</span>}</ChipMenu></>));
  const passive = host.querySelector('[data-group="model"]')!;
  expect(passive.tagName).toBe("SPAN");
  expect(passive.classList.contains("v2-control")).toBe(false);
  expect(passive.className).not.toContain("border");
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!;
  expect(trigger.classList.contains("v2-control")).toBe(true);
  act(() => trigger.click());
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
});
