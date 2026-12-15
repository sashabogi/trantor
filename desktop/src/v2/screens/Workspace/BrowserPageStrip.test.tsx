// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BrowserPageStrip } from "./BrowserPageStrip";
import type { BrowserPage } from "./browserModel";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("BrowserPageStrip", () => {
  it("uses sans for page labels in browser chrome", () => {
    const pages: BrowserPage[] = [{ id: "page-1", title: "Fleet dashboard", url: "https://example.test", loading: false, driver: null }];
    act(() => root.render(<BrowserPageStrip pages={pages} activePage="page-1" onSelect={() => {}} onClose={() => {}} onNew={() => {}} />));
    const label = host.querySelector('[role="tab"] span');
    expect(label?.textContent).toBe("example.test");
    expect(label?.className).not.toContain("v2-mono");
  });
});
