// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PageHeader } from "./PageHeader";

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

describe("PageHeader", () => {
  it("opens with one display title, one muted reading subtitle, and trailing actions", () => {
    act(() => root.render(<PageHeader title="Usage and costs" subtitle="Read from the hub's turn log." actions={<button type="button">Export</button>} />));
    const header = host.querySelector("[data-page-header]");
    expect(header?.querySelectorAll("h1")).toHaveLength(1);
    expect(header?.querySelector("h1")?.className).toContain("text-v2-display");
    expect(header?.querySelector("h1")?.className).toContain("font-semibold");
    expect(header?.querySelectorAll("p")).toHaveLength(1);
    expect(header?.querySelector("p")?.className).toContain("text-v2-reading");
    expect(header?.querySelector("p")?.className).toContain("text-[var(--v2-muted)]");
    expect(header?.querySelector("[data-page-header-actions]")?.textContent).toBe("Export");
  });
});
