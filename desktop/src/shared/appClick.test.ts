// @vitest-environment happy-dom
// #14629: the app_click socket script in a DOM, the way app_input.js's tests run it: a treeitem
// is clicked by name (the old matcher substring-matched the whole "Source control" column), and
// ambiguity or no match is an error naming the candidates, never a click on something else.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import clickScript from "../../src-tauri/src/browser/app_click.js?raw";

type ClickArgs = { name?: string; selector?: string };
const run = (args: ClickArgs) => JSON.parse(new Function("a", clickScript)(args));
const rect = new DOMRect(0, 0, 20, 8);

let clicks: Event[];
let seq: string[];
const onAny = (e: Event) => { clicks.push(e); };

beforeEach(() => {
  clicks = [];
  seq = [];
  // happy-dom lays nothing out, so every element would be "invisible"; give them all a box
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect);
  document.addEventListener("click", onAny);
});
afterEach(() => {
  document.removeEventListener("click", onAny);
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const tree = (inner: string) =>
  `<main data-screen="workspace"><aside aria-label="Source control">${inner}</aside></main>`;

describe("app click socket script", () => {
  it("clicks the treeitem named README.md, never the Source control column around it", () => {
    document.body.innerHTML = tree(
      `<div role="treeitem" aria-level="1" data-path="README.md" tabindex="0" title="README.md">README.md</div>`,
    );
    const row = document.querySelector('[role="treeitem"]')!;
    row.addEventListener("pointerdown", () => seq.push("pointerdown"));
    row.addEventListener("mousedown", () => seq.push("mousedown"));
    row.addEventListener("pointerup", () => seq.push("pointerup"));
    row.addEventListener("mouseup", () => seq.push("mouseup"));
    row.addEventListener("click", () => seq.push("click"));

    const result = run({ name: "README.md" });
    expect(result).toEqual({ ok: true, name: "README.md" });
    expect(clicks.map(e => e.target)).toEqual([row]);
    expect(seq).toEqual(["pointerdown", "mousedown", "pointerup", "mouseup", "click"]);
  });

  it("a marked row still matches: counts and the git letter ride the trimmed text", () => {
    document.body.innerHTML = tree(
      `<div role="treeitem" data-path="README.md" tabindex="0">README.md\n  <span data-counts>+3</span>\n  <span aria-label="Modified">M</span>\n</div>`,
    );
    const row = document.querySelector('[role="treeitem"]')!;
    const result = run({ name: "README.md" });
    expect(result).toEqual({ ok: true, name: "README.md +3 M" });
    expect(clicks.map(e => e.target)).toEqual([row]);
  });

  it("an exact match beats a prefix match", () => {
    document.body.innerHTML = tree(
      `<div role="treeitem" data-path="README.md">README.md</div><div role="treeitem" data-path="README.md.old">README.md.old</div>`,
    );
    const result = run({ name: "README.md" });
    expect(result).toEqual({ ok: true, name: "README.md" });
    expect(clicks.map(e => e.target)).toEqual([document.querySelector('[data-path="README.md"]')!]);
  });

  it("a unique prefix matches when nothing is exact, and answers with the full name", () => {
    document.body.innerHTML = tree(`<div role="treeitem" data-path="README.md.old">README.md.old</div>`);
    const result = run({ name: "README" });
    expect(result).toEqual({ ok: true, name: "README.md.old" });
    expect(clicks).toHaveLength(1);
  });

  it("several equal matches are an error naming the candidates, and nothing is clicked", () => {
    document.body.innerHTML = tree(
      `<div role="treeitem" data-path="README.md">README.md</div>`,
    ) + `<button type="button" role="tab" aria-selected="false">README.md</button>`;
    const result = run({ name: "README.md" });
    expect(result.ok).toBe(false);
    expect(result.error).toBe("ambiguous");
    expect(result.message).toBe('"README.md" matches 2 elements in this window: treeitem "README.md", tab "README.md"');
    expect(clicks).toEqual([]);
  });

  it("no match is an explicit error, and the old container fallback never fires", () => {
    // the whole tree text lives in the Source control column, but no candidate is named README.md
    document.body.innerHTML = tree(`<div>README.md</div><div>src</div>`);
    const result = run({ name: "README.md" });
    expect(result).toEqual({ ok: false, error: "not_found", message: 'no element is named "README.md" in this window' });
    expect(clicks).toEqual([]);
    expect(run({ name: "Nope" }).message).toBe('no element is named "Nope" in this window');
  });

  it("the aria-label is the name, else the trimmed text; matching folds case and whitespace", () => {
    document.body.innerHTML = `<button type="button" aria-label="New file">＋</button><button type="button">Side by side</button>`;
    expect(run({ name: "new  FILE" })).toEqual({ ok: true, name: "New file" });
    expect(run({ name: " Side  By  Side " })).toEqual({ ok: true, name: "Side by side" });
  });

  it("hidden elements are not candidates", () => {
    document.body.innerHTML = tree(
      `<div role="treeitem" data-path="README.md" style="display: none">README.md</div>`,
    );
    const result = run({ name: "README.md" });
    expect(result).toEqual({ ok: false, error: "not_found", message: 'no element is named "README.md" in this window' });
    expect(clicks).toEqual([]);
  });

  it("the selector path still clicks and reports the accessible name", () => {
    document.body.innerHTML = tree(`<div role="treeitem" data-path="README.md" tabindex="0">README.md</div>`);
    const row = document.querySelector('[role="treeitem"]')!;
    expect(run({ selector: '[data-path="README.md"]' })).toEqual({ ok: true, name: "README.md" });
    expect(clicks.map(e => e.target)).toEqual([row]);
    expect(run({ selector: "#gone" })).toEqual({ ok: false, error: "not_found", message: "no element matches #gone in this window" });
  });
});
