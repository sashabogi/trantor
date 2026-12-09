// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StatusGlyph, type StatusGlyphKind } from "./StatusGlyph";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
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

const cases: [StatusGlyphKind, string][] = [
  ["working", "Working"], ["needs", "Needs you"], ["done", "Done"],
  ["failed", "Failed"], ["idle", "Idle or stopped"],
];

describe("StatusGlyph", () => {
  it.each(cases)("%s has a persistent accessible glyph and label", (status, label) => {
    act(() => root.render(<StatusGlyph status={status} size={20} />));
    const glyph = host.querySelector(`[data-status-glyph="${status}"]`);
    expect(glyph?.getAttribute("role")).toBe("img");
    expect(glyph?.getAttribute("aria-label")).toBe(label);
    expect(glyph?.getAttribute("width")).toBe("20");
    expect(glyph?.getAttribute("height")).toBe("20");
    expect(glyph?.children.length).toBeGreaterThan(0);
  });

  it("keeps the five geometries distinct without relying on colour", () => {
    act(() => root.render(<StatusGlyph status="working" />));
    expect(host.querySelectorAll("circle")).toHaveLength(2);
    act(() => root.render(<StatusGlyph status="needs" />));
    expect(host.querySelector('path[d^="M12 2.5l10 18"]')).not.toBeNull();
    act(() => root.render(<StatusGlyph status="done" />));
    expect(host.querySelector('path[d="M7 12.5l3.2 3.2L17 8.8"]')).not.toBeNull();
    act(() => root.render(<StatusGlyph status="failed" />));
    expect(host.querySelector('rect[transform="rotate(45 12 12)"]')).not.toBeNull();
    act(() => root.render(<StatusGlyph status="idle" />));
    expect(host.querySelector("circle")?.getAttribute("stroke-dasharray")).toBe("3.2 3");
  });
});
