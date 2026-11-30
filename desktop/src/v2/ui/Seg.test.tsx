// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Seg } from "./Seg";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); vi.unstubAllGlobals(); });

it.each([false, true])("renders counts and accessible state dots (fill=%s)", fill => {
  act(() => root.render(<Seg label="Views" value="terminal" onChange={() => {}} fill={fill} options={[
    { value: "terminal", label: "Terminal", signal: "working" },
    { value: "changes", label: "Changes", count: 4, signal: "needs" },
    { value: "browser", label: "Browser", count: 0, signal: "loading" },
  ]} />));
  expect([...host.querySelectorAll('[role="img"]')].map(e => e.getAttribute("aria-label"))).toEqual(["working", "needs you", "page loading"]);
  expect([...host.querySelectorAll("button")].map(e => e.textContent)).toEqual(["Terminal", "Changes4", "Browser"]);
  expect(host.querySelector('[aria-label="needs you"]')?.className).not.toContain("v2-pulse");
  expect(host.querySelector('[aria-label="working"]')?.className).toContain("v2-pulse");
});

it("preserves existing selection, labels, titles and disabled options without new fields", () => {
  const change = vi.fn();
  act(() => root.render(<Seg label="Mode" value="one" onChange={change} options={[
    { value: "one", label: "One" }, { value: "two", label: "Two", disabled: true, title: "Unavailable" },
    { value: "three", label: "Three" },
  ]} />));
  const buttons = host.querySelectorAll("button");
  expect(buttons[0].getAttribute("aria-pressed")).toBe("true");
  expect(buttons[1].title).toBe("Unavailable");
  expect(host.querySelector('[role="img"], .v2-mono')).toBeNull();
  act(() => buttons[1].click());
  expect(change).not.toHaveBeenCalled();
  act(() => buttons[2].click());
  expect(change).toHaveBeenCalledWith("three");
});
