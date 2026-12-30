// @vitest-environment happy-dom
// The way back from the graph (#11603): the Back chip appears only for the file the graph opened.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BackToGraph } from "./BackToGraph";
import { isGraphBackKey } from "./graphOrigin";

// SAFETY: React's act() reads this flag off globalThis; the cast adds the one key TS does not know.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;


let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

const click = (el: Element | null) => {
  act(() => {
    // SAFETY: every element passed in is a button the test just queried, and a button is an HTMLElement.
    (el as HTMLElement).click();
  });
};
describe("BackToGraph", () => {
  const render = (origin: { project: string; path: string } | null, project: string, activePath: string | null, onBack = () => {}) =>
    act(() => root.render(<BackToGraph origin={origin} project={project} at={{ path: activePath }} onBack={onBack} />));

  it("shows only for the file the graph opened, in that project", () => {
    render(null, "p", "src/a.ts");
    expect(host.querySelector('[data-testid="back-to-graph"]')).toBeNull();
    render({ project: "p", path: "src/a.ts" }, "p", "src/b.ts");
    expect(host.querySelector('[data-testid="back-to-graph"]')).toBeNull();
    render({ project: "p", path: "src/a.ts" }, "other", "src/a.ts");
    expect(host.querySelector('[data-testid="back-to-graph"]')).toBeNull();
    render({ project: "p", path: "src/a.ts" }, "p", "src/a.ts");
    expect(host.querySelector('[data-testid="back-to-graph"]')).not.toBeNull();
  });

  it("returns to the graph when clicked", () => {
    let backs = 0;
    render({ project: "p", path: "src/a.ts" }, "p", "src/a.ts", () => { backs++; });
    click(host.querySelector('[data-testid="back-to-graph"]'));
    expect(backs).toBe(1);
  });

  it("recognises Cmd+[ and Ctrl+[ only", () => {
    expect(isGraphBackKey({ metaKey: true, ctrlKey: false, key: "[" })).toBe(true);
    expect(isGraphBackKey({ metaKey: false, ctrlKey: true, key: "[" })).toBe(true);
    expect(isGraphBackKey({ metaKey: false, ctrlKey: false, key: "[" })).toBe(false);
    expect(isGraphBackKey({ metaKey: true, ctrlKey: false, key: "]" })).toBe(false);
  });
});
