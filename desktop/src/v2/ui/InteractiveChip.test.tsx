// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { InteractiveChip } from "./InteractiveChip";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

it.each(["filter", "radio", "menu", "remove"] as const)("provides %s semantics, a cue and a named target", mode => {
  const click = vi.fn();
  act(() => root.render(<InteractiveChip mode={mode} selected expanded onClick={click}>Working</InteractiveChip>));
  const button = host.querySelector("button")!;
  expect(!!button.querySelector("svg")).toBe(mode === "menu" || mode === "remove");
  expect(button.getAttribute("data-size")).toBe("md");
  expect(button.getAttribute("aria-pressed")).toBe(mode === "filter" ? "true" : null);
  expect(button.getAttribute("aria-checked")).toBe(mode === "radio" ? "true" : null);
  expect(button.getAttribute("aria-expanded")).toBe(mode === "menu" ? "true" : null);
  expect(button.getAttribute("role")).toBe(mode === "radio" ? "radio" : null);
  act(() => button.click());
  expect(click).toHaveBeenCalledOnce();
});

it("keeps unavailable filters visible and explains why they cannot activate", () => {
  const click = vi.fn();
  act(() => root.render(<InteractiveChip disabledReason="Connect the hub" onClick={click}>Live</InteractiveChip>));
  const button = host.querySelector("button")!;
  act(() => button.click());
  expect(click).not.toHaveBeenCalled();
  expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe("Connect the hub");
});


it("moves focus and selection within a radio group without extra tab stops", () => {
  function Filters() {
    const [value, setValue] = useState("all");
    return <div role="radiogroup" aria-label="Status">{["all", "working", "done"].map(option =>
      <InteractiveChip key={option} mode="radio" selected={value === option} onClick={() => setValue(option)}>{option}</InteractiveChip>)}</div>;
  }
  act(() => root.render(<Filters />));
  const buttons = [...host.querySelectorAll("button")];
  act(() => buttons[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })));
  expect(document.activeElement).toBe(buttons[1]);
  expect(buttons[1].getAttribute("aria-checked")).toBe("true");
  expect(buttons.map(button => button.tabIndex)).toEqual([-1, 0, -1]);
});
