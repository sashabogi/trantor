// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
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
