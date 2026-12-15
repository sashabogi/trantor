// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readReviewTabs, reviewTabsKey, reviewTargetKey, type ReviewTarget } from "./chatColumnState";
import { ReviewTabs } from "./ReviewTabs";
import { activeReviewTab, closeAllReviewTabs, closeOtherReviewTabs, closeReviewTab, EMPTY_REVIEW_TABS, openReviewTab, pinReviewTab, reviewTabId, type ReviewTabsState } from "./reviewTabsModel";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const diff = (path: string): ReviewTarget => ({ kind: "diff", scope: null, path });
const opened = (state: ReviewTabsState, path: string, preview = true) => openReviewTab(state, diff(path), preview);

let host: HTMLDivElement;
let root: Root;
let current: ReviewTabsState;
let mem: Map<string, string>;

beforeEach(() => {
  mem = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => mem.get(key) ?? null, setItem: (key: string, value: string) => { mem.set(key, value); },
    removeItem: (key: string) => { mem.delete(key); }, clear: () => mem.clear(), key: () => null, length: 0,
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Harness({ initial }: { initial: ReviewTabsState }) {
  const [state, setState] = useState(initial);
  const commit = (next: ReviewTabsState) => { current = next; setState(next); };
  return <ReviewTabs tabs={state.tabs} activeId={state.activeId}
    onActivate={id => commit({ ...state, activeId: id })} onPin={id => commit(pinReviewTab(state, id))}
    onClose={id => commit(closeReviewTab(state, id))} onCloseOthers={id => commit(closeOtherReviewTabs(state, id))}
    onCloseAll={() => commit(closeAllReviewTabs())} />;
}

const mount = async (initial: ReviewTabsState) => {
  current = initial;
  await act(async () => root.render(<Harness initial={initial} />));
};
const visibleTabs = () => [...host.querySelectorAll<HTMLElement>("[data-review-tab]")];
const tabButton = (path: string) => visibleTabs().find(tab => tab.getAttribute("data-review-tab") === reviewTabId(diff(path)))?.querySelector<HTMLButtonElement>('[role="tab"]');
const menuItem = (label: string) => [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(item => item.textContent === label);

describe("review tab transitions", () => {
  it("replaces the preview, keeps pinned tabs, and opens pinned tabs when previews are off", () => {
    let state = opened(EMPTY_REVIEW_TABS, "src/a.ts");
    state = opened(state, "src/b.ts");
    expect(state.tabs.map(tab => tab.target.path)).toEqual(["src/b.ts"]);
    expect(state.tabs[0].pinned).toBe(false);
    state = pinReviewTab(state, state.activeId!);
    state = opened(state, "src/c.ts");
    expect(state.tabs.map(tab => [tab.target.path, tab.pinned])).toEqual([["src/b.ts", true], ["src/c.ts", false]]);
    state = opened(state, "src/d.ts", false);
    expect(state.tabs.map(tab => [tab.target.path, tab.pinned])).toEqual([["src/b.ts", true], ["src/c.ts", false], ["src/d.ts", true]]);
  });

  it("activates an existing review and chooses a neighbor when the active tab closes", () => {
    let state = opened(EMPTY_REVIEW_TABS, "a.ts", false);
    state = opened(state, "b.ts", false);
    state = opened(state, "c.ts", false);
    state = opened(state, "a.ts");
    expect(state.tabs).toHaveLength(3);
    expect(activeReviewTab(state)?.target.path).toBe("a.ts");
    state = closeReviewTab(state, reviewTabId(diff("a.ts")));
    expect(activeReviewTab(state)?.target.path).toBe("b.ts");
    state = closeOtherReviewTabs(state, reviewTabId(diff("c.ts")));
    expect(state.tabs.map(tab => tab.target.path)).toEqual(["c.ts"]);
    expect(closeAllReviewTabs()).toEqual(EMPTY_REVIEW_TABS);
  });

  it("restores every project tab and migrates the old single target", () => {
    const a = diff("src/a.ts");
    const b = diff("src/b.ts");
    mem.set(reviewTabsKey("trantor"), JSON.stringify({ tabs: [{ target: a, pinned: true }, { target: b, pinned: false }], activeId: reviewTabId(b) }));
    expect(readReviewTabs("trantor")).toEqual({ tabs: [
      { id: reviewTabId(a), target: a, pinned: true }, { id: reviewTabId(b), target: b, pinned: false },
    ], activeId: reviewTabId(b) });
    mem.set(reviewTargetKey("scribe"), JSON.stringify(a));
    expect(readReviewTabs("scribe")).toEqual({ tabs: [{ id: reviewTabId(a), target: a, pinned: false }], activeId: reviewTabId(a) });
  });
});

describe("review tab controls", () => {
  it("shows the file and folder with a full-path tooltip, and double-click pins the preview", async () => {
    await mount(opened(EMPTY_REVIEW_TABS, "src/a.ts"));
    const button = tabButton("src/a.ts")!;
    expect(button.title).toBe("src/a.ts · Project checkout");
    expect(button.textContent).toContain("a.ts");
    expect(button.textContent).toContain("src");
    expect(button.querySelector(".italic")).not.toBeNull();
    await act(async () => button.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(current.tabs[0].pinned).toBe(true);
    expect(tabButton("src/a.ts")?.querySelector(".italic")).toBeNull();
  });

  it("closes with the x and middle-click, and Close all empties the strip", async () => {
    let state = opened(EMPTY_REVIEW_TABS, "a.ts", false);
    state = opened(state, "b.ts", false);
    state = opened(state, "c.ts", false);
    await mount(state);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-review-tab] [aria-label="Close c.ts"]')?.click());
    expect(current.tabs.map(tab => tab.target.path)).toEqual(["a.ts", "b.ts"]);
    await act(async () => tabButton("a.ts")?.dispatchEvent(new MouseEvent("auxclick", { bubbles: true, button: 1 })));
    expect(current.tabs.map(tab => tab.target.path)).toEqual(["b.ts"]);
    await act(async () => tabButton("b.ts")?.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 20, clientY: 30 })));
    await act(async () => menuItem("Close all")?.click());
    expect(current).toEqual(EMPTY_REVIEW_TABS);
    expect(visibleTabs()).toHaveLength(0);
  });

  it("keeps the active tab visible and lists every review with close buttons in the overflow menu", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-review-tab-bar") ? 100 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-review-measure") ? 600 : 0;
    });
    let state = opened(EMPTY_REVIEW_TABS, "a.ts", false);
    state = opened(state, "b.ts", false);
    state = opened(state, "c.ts", false);
    state = { ...state, activeId: reviewTabId(diff("b.ts")) };
    await mount(state);
    expect(visibleTabs().map(tab => tab.querySelector('[role="tab"]')?.textContent)).toEqual(["b.tsProject checkout"]);
    const more = host.querySelector<HTMLButtonElement>('[aria-label="2 more reviews"]')!;
    expect(more.textContent).toBe("2 more");
    await act(async () => more.click());
    expect(host.querySelectorAll('[role="menu"][aria-label="Open reviews"] [role="menuitem"]')).toHaveLength(3);
    await act(async () => host.querySelector<HTMLButtonElement>('[role="menu"] [aria-label="Close a.ts"]')?.click());
    expect(current.tabs.map(tab => tab.target.path)).toEqual(["b.ts", "c.ts"]);
    expect(host.querySelectorAll('[role="menu"] [role="menuitem"]')).toHaveLength(2);
    await act(async () => menuItem("c.tsProject checkout")?.click());
    expect(current.activeId).toBe(reviewTabId(diff("c.ts")));
    expect(visibleTabs()[0]?.getAttribute("data-active")).toBe("true");
  });
});
