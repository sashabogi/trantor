// #14997: a running CSS animation keeps WebKit scheduling rendering work even between steps, and stepping the loops
// only halved the cost. Outside Lively no `infinite` animation may exist in the shipped sheets at all; looping cues
// are posed from the one ticker's data-frame instead.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MOTION_FRAMES } from "./motionTicker";

const SHEETS = ["../theme.css", "../screens/Workspace/workspaceMotion.css", "./appearance.css"]
  .map(path => readFileSync(new URL(path, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, ""));

type Rule = { selector: string; body: string };
type Parsed = { rules: Rule[] };

/** Splits one sheet into style rules, looking inside @media and @container; keyframes and @property are skipped. */
function parse(css: string, into: Parsed = { rules: [] }): Parsed {
  let i = 0;
  while (i < css.length) {
    const open = css.indexOf("{", i);
    if (open < 0) break;
    let depth = 1;
    let close = open + 1;
    for (; close < css.length && depth > 0; close++) depth += css[close] === "{" ? 1 : css[close] === "}" ? -1 : 0;
    const prelude = css.slice(i, open).trim();
    const inner = css.slice(open + 1, close - 1);
    if (/^@(media|container|supports)\b/.test(prelude)) parse(inner, into);
    else if (!prelude.startsWith("@")) into.rules.push({ selector: prelude, body: inner });
    i = close;
  }
  return into;
}

const rules = SHEETS.reduce<Parsed>((acc, css) => parse(css, acc), { rules: [] }).rules;
const LIVELY = '[data-vitality="lively"]';
const inLively = (rule: Rule) => rule.selector.split(",").every(p => p.includes(LIVELY));
const loops = (rule: Rule) => /\banimation(-iteration-count)?\s*:[^;]*\binfinite\b/.test(rule.body);

describe("no looping CSS animation outside Lively (#14997)", () => {
  it("has none in Standard, Calm or reduced motion: every infinite animation is scoped to Lively", () => {
    const offenders = rules.filter(r => loops(r) && !inLively(r)).map(r => r.selector);
    expect(offenders).toEqual([]);
  });

  it("still finds the Lively loops, so the parser is reading the sheets", () => {
    const lively = rules.filter(r => loops(r) && inLively(r)).map(r => r.selector);
    expect(lively.length).toBeGreaterThanOrEqual(10);
    expect(lively).toContain('[data-vitality="lively"] .v2-sa-box[data-state="working"]');
  });

  it("poses the astronaut, the sweeps and the seat bands for every frame the ticker writes", () => {
    const selectors = rules.map(r => r.selector);
    for (let k = 0; k < MOTION_FRAMES; k++) {
      for (const base of ['.v2-sa-box', '.v2-sweep', '.ws-seat-motion']) {
        expect(selectors.some(s => s.startsWith(`${base}[data-frame="${k}"]`)), `${base} frame ${k}`).toBe(true);
      }
    }
  });

  it("keeps the working pane edge a static accent colour in Standard", () => {
    const edge = rules.find(r => r.selector.includes("[data-v2-pane][data-working]:not([data-active])"));
    expect(edge?.body).toContain("border-color: var(--v2-accent-edge)");
    expect(edge && loops(edge)).toBe(false);
  });
});
