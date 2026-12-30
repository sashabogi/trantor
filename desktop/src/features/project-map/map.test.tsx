// @vitest-environment happy-dom
// #19034: the map a person understands. Names and purposes at every size, links in the gaps, and the way in and out.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import shop from "../../../../test/fixtures/project-map.json";
import { layoutMap, routeLinks, type CardSize } from "./mapLayout";
import { resetMapViewStates } from "./mapViewState";
import { calmLinks, cardText, indexMap, linksOn, mainParts, neighbours, type MapPart, type ProjectMap } from "./model";
import { ProjectMapView } from "./ProjectMapView";

// SAFETY: the fixture is the engine's own file of this schema; JSON imports only widen its literal kinds to string.
const map = shop as ProjectMap;
let host: HTMLDivElement, root: Root, opened: string[];
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.createElement("div"); document.body.append(host); root = createRoot(host); opened = []; });
afterEach(() => { act(() => root.unmount()); host.remove(); resetMapViewStates(); vi.unstubAllGlobals(); });
const show = (m = map) => act(() => root.render(<ProjectMapView map={m} openFile={p => opened.push(p)} openCommit={sha => opened.push(sha)} ask={text => opened.push(text)} />));
const card = (id: string) => host.querySelector<HTMLElement>(`[data-part="${id}"]`);
const click = (el: Element | null | undefined) => act(() => { el?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const button = (text: string) => [...host.querySelectorAll("button")].find(b => b.textContent?.includes(text));
const press = (el: Element | null | undefined, key: string) => act(() => { el?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
const panel = () => host.querySelector("aside")?.textContent ?? "";

function many(n: number): ProjectMap {
  const parts: MapPart[] = Array.from({ length: n }, (_, i) => ({ id: `p${i}`, name: `Part ${i}`, kind: (["app", "server", "library", "tool", "data", "outside"] as const)[i % 6], summary: `Does thing ${i}.`, files: i, lines: i, languages: [], parent: null, changed: 0 }));
  return { ...map, project: "many", parts, files: [], flows: [], recent: [], missing: [], links: parts.map((p, i) => ({ from: p.id, to: `p${(i * 7 + 3) % n}`, kind: "uses", count: 1 + i % 5, examples: [] })) };
}

describe("the first screen", () => {
  it("says what the project is and shows every part with its name and its purpose, at every size", () => {
    show();
    expect(host.textContent).toContain(map.summary);
    for (const size of ["Smaller cards", "Smaller cards", "Larger cards"]) {
      for (const part of map.parts.filter(p => p.parent === null)) {
        expect(card(part.id)?.textContent).toContain(part.name);
        const said = card(part.id)?.querySelector(".pmap-card-text")?.textContent ?? "";
        expect(said.length).toBeGreaterThan(20);
        expect(said).not.toContain("…");
        expect(said === part.short || part.summary.startsWith(said.replace(/\.$/, ""))).toBe(true);
      }
      click(host.querySelector(`[aria-label="${size}"]`));
    }
  });
  it("puts a whole short form on the card, never one that was cut itself", () => {
    const part = { ...map.parts[1], summary: "Takes the orders the page sends, checks them against the stock, stores them and asks the payment service to charge the card." };
    expect(cardText({ ...part, short: "Takes orders and charges the card." }, 78)).toBe("Takes orders and charges the card.");
    expect(cardText({ ...part, short: "Takes the orders the page sends, checks them against the sto…" }, 78)).toBe("Takes the orders the page sends, checks them against the stock.");
  });
  it("says in words what could not be found out", () => { show(); expect(panel()).toContain(map.missing[0].why); });
  it("opens a crowded project with its main parts and the rest on a click", () => {
    show(many(200));
    expect(host.querySelectorAll(".pmap-card")).toHaveLength(18);
    click(button("Show the other 182"));
    expect(host.querySelectorAll(".pmap-card")).toHaveLength(200);
    click(button("Show only the main parts"));
    expect(host.querySelectorAll(".pmap-card")).toHaveLength(18);
  });
});

describe("where cards and links lie", () => {
  it.each([["shop", map, 1050], ["forty parts", many(40), 1050], ["forty, narrow", many(40), 560], ["two hundred", many(200), 1500]] as const)("keeps cards apart and links off the cards: %s", (_, m, width) => {
    const index = indexMap(m), links = linksOn(index, null), { shown } = mainParts(index.children.get(null) ?? [], links, true, index.changed);
    for (const size of [null, "small", "medium", "large"] satisfies (CardSize | null)[]) {
      const layout = layoutMap(shown, links, width, 780, size);
      expect(new Set(layout.cards.map(c => `${c.x} ${c.y}`)).size).toBe(shown.length);
      const crossed: string[] = [];
      for (const route of routeLinks(layout, links)) {
        const at = [...route.d.matchAll(/[MLQ ](-?[\d.]+) (-?[\d.]+)/g)].map(([, x, y]) => [Number(x), Number(y)]);
        for (let i = 1; i < at.length; i++) for (const c of layout.cards) {
          const [x1, x2] = [at[i - 1][0], at[i][0]].sort((a, b) => a - b), [y1, y2] = [at[i - 1][1], at[i][1]].sort((a, b) => a - b);
          if (x2 > c.x + 1 && x1 < c.x + c.w - 1 && y2 > c.y + 1 && y1 < c.y + c.h - 1) crossed.push(`${route.link.from} to ${route.link.to} crosses ${c.id}`);
        }
      }
      expect(crossed).toEqual([]);
    }
  });
  it("draws fewer links while nothing is picked, and leaves no linked part without one", () => {
    const links = linksOn(indexMap(many(40)), null), calm = calmLinks(links);
    expect(calm.length).toBeLessThan(links.length);
    expect(new Set(calm.flatMap(l => [l.from, l.to]))).toEqual(new Set(links.flatMap(l => [l.from, l.to])));
  });
});

describe("one part", () => {
  it("says what it uses, who uses it and what changed, summed up from inside it", () => {
    const { uses, usedBy } = neighbours(indexMap(map), "server");
    expect(uses.map(l => l.to)).toEqual(["shared", "payments-example"]);
    expect(usedBy.map(l => l.from)).toEqual(["app"]);
    show(); click(card("server"));
    expect(card("server")?.getAttribute("aria-pressed")).toBe("true");
    for (const text of ["Shared order rules", "The shop page", "Sold-out treats"]) expect(panel()).toContain(text);
  });
  it("opens to its inner parts and files; a file opens in the viewer, and coming back lands on the same part", () => {
    show(); click(card("server")); click(button("Open its 1 part"));
    expect(card("warehouse")).not.toBeNull();
    expect(button("The order emails")).toBeUndefined();
    click(button("directly in this part"));
    click(button("The order emails"));
    expect(opened).toEqual(["server/email.mjs"]);
    act(() => root.unmount()); root = createRoot(host); show();
    expect(host.querySelector("h2")?.textContent).toBe("The order server");
    click(button("example-shop"));
    expect(card("app")).not.toBeNull();
  });
  it("works from the keyboard: arrows move, Enter on a picked card opens it, Escape goes back out", () => {
    show();
    const first = host.querySelector<HTMLElement>('.pmap-card[tabindex="0"]');
    first?.focus(); press(first, "ArrowDown");
    expect(document.activeElement).not.toBe(first);
    click(card("server")); press(card("server"), "Enter");
    expect(card("warehouse")).not.toBeNull();
    expect(document.activeElement?.tagName).toBe("H2");
    press(document.activeElement, "Escape");
    expect(card("server")?.getAttribute("aria-pressed")).toBe("true");
    expect(document.activeElement).toBe(card("server"));
    press(card("server"), "Escape");
    expect(card("server")?.getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(card("server"));
  });
});
