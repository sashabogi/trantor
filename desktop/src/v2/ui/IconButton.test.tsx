// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { IconButton } from "./IconButton";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
});

async function classesOf(className?: string) {
  await act(async () => root.render(<IconButton label="Start" title="Start" className={className}>x</IconButton>));
  return host.querySelector("button")!.className.split(/\s+/);
}

it("is positioned relative by default so its badge has an anchor", async () => {
  expect(await classesOf()).toContain("relative");
});

// #14576: Tailwind emits .relative after .absolute, so a forced relative silently beat the rail's
// absolute Start button and pushed it out of view.
it("never adds relative when the caller positions it absolute, fixed or sticky", async () => {
  for (const position of ["absolute top-1 right-1", "fixed", "opacity-60 sticky"]) {
    const classes = await classesOf(position);
    expect(classes).not.toContain("relative");
    expect(classes.join(" ")).toContain(position.split(" ").find(c => ["absolute", "fixed", "sticky"].includes(c)));
  }
});

it("does not mistake a class that merely contains the word for positioning", async () => {
  expect(await classesOf("absolute-ish-name")).toContain("relative");
});


it("shows a keyboard tooltip immediately and Escape dismisses it without moving focus", async () => {
  await act(async () => root.render(<IconButton label="Search project" title="Search project" shortcut="⌘K">x</IconButton>));
  const button = host.querySelector("button")!;
  await act(async () => button.focus());
  const tooltip = document.querySelector('[role="tooltip"]');
  expect(tooltip?.textContent).toBe("Search project⌘K");
  expect(button.getAttribute("aria-describedby")).toBe(tooltip?.id);
  await act(async () => button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  expect(document.activeElement).toBe(button);
});

it("waits for 400ms pointer rest and cancels a pending tooltip on leave", async () => {
  vi.useFakeTimers();
  await classesOf();
  const button = host.querySelector("button")!;
  await act(async () => button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })));
  await act(async () => vi.advanceTimersByTime(399));
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  await act(async () => vi.advanceTimersByTime(1));
  expect(document.querySelector('[role="tooltip"]')).not.toBeNull();
  await act(async () => button.dispatchEvent(new PointerEvent("pointerout", { bubbles: true })));
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
  await act(async () => button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true })));
  await act(async () => button.dispatchEvent(new PointerEvent("pointerout", { bubbles: true })));
  await act(async () => vi.advanceTimersByTime(400));
  expect(document.querySelector('[role="tooltip"]')).toBeNull();
});

it.each([18, 20, 22, 24, 26, 28, 30])("normalizes legacy %spx targets to compact or standard", async size => {
  await act(async () => root.render(<IconButton label="Close file" title="Close file" size={size}>x</IconButton>));
  expect(host.querySelector("button")?.style.width).toBe(size <= 24 ? "24px" : "28px");
});
