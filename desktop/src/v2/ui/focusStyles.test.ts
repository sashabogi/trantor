// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { URL as FileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let style: HTMLStyleElement;
let host: HTMLDivElement;
beforeEach(() => {
  style = document.createElement("style");
  style.textContent = readFileSync(new FileURL("../theme.css", import.meta.url), "utf8");
  document.head.append(style);
  host = document.createElement("div");
  host.className = "v2-root";
  document.body.append(host);
});
afterEach(() => { style.remove(); host.remove(); });

function rule(selector: string) {
  const found = Array.from(style.sheet?.cssRules ?? []).find(r => r instanceof CSSStyleRule && r.selectorText === selector);
  if (!(found instanceof CSSStyleRule)) throw new Error(`Missing style: ${selector}`);
  return found.style;
}

describe("focus and motion styles", () => {
  it("uses a soft ambient glow and thin edge gradients that brighten at the centre of each side", () => {
    const tokens = rule(":root");
    expect(tokens.getPropertyValue("--v2-focus-ring")).toBe("0 0 28px rgba(155,161,255,.12)");
    expect(tokens.getPropertyValue("--v2-focus-edge-horizontal")).toBe("linear-gradient(90deg, transparent 8%, rgba(155,161,255,.75) 50%, transparent 92%)");
    expect(tokens.getPropertyValue("--v2-focus-edge-vertical")).toBe("linear-gradient(180deg, transparent 12%, rgba(155,161,255,.55) 50%, transparent 88%)");
    expect(tokens.getPropertyValue("--v2-focus-glow-horizontal")).toContain("rgba(155,161,255,.35) 50%");
    expect(tokens.getPropertyValue("--v2-focus-glow-vertical")).toContain("rgba(155,161,255,.25) 50%");
    expect(rule(".v2-composer").borderWidth).toBe("1px");
    const edge = rule(".v2-composer::before");
    expect(edge.backgroundPosition).toBe("center top, center bottom, left center, right center");
    expect(edge.backgroundSize).toBe("100% 1px, 100% 1px, 1px 100%, 1px 100%");
    expect(edge.backgroundRepeat).toBe("no-repeat");
    expect(edge.backgroundColor).toBe("var(--v2-edge-2)");
    const glow = rule(".v2-composer::after");
    expect(glow.filter).toBe("blur(12px)");
    expect(glow.getPropertyValue("inset")).toBe("-3px");
    // the glow blurs thick strips so light survives; the visible edge above stays 1px
    expect(glow.backgroundSize).toBe("100% 6px, 100% 6px, 6px 100%, 6px 100%");
    expect(glow.zIndex).toBe("-1");
    expect(glow.opacity).toBe("0");
    expect(glow.transition).toContain("opacity var(--v2-dur-2)");
    expect([1, 2, 3].map(n => tokens.getPropertyValue(`--v2-dur-${n}`))).toEqual(["var(--v2-motion-instant)", "var(--v2-motion-fast)", "var(--v2-motion-base)"]);
    expect(rule(".v2-composer:focus-within").boxShadow).toBe("var(--v2-focus-ring)");
    expect(rule(".v2-composer:focus-within::before, .v2-composer:focus-within::after").opacity).toBe("1");
    expect(rule(".v2-composer .v2-composer-field").outlineStyle).toBe("none");
    expect(rule(".v2-composer .v2-composer-field").boxShadow).toBe("none");
  });

  it.each(["input", "select", "textarea"])("gives a focused %s the small ring", tag => {
    const field = document.createElement(tag);
    host.append(field);
    field.focus();
    expect(getComputedStyle(field).borderWidth).toBe("1px");
    expect(rule(":root").getPropertyValue("--v2-focus-edge-sm")).toBe("rgba(155,161,255,.60)");
    expect(getComputedStyle(field).outlineStyle).toBe("none");
    expect(getComputedStyle(field).boxShadow).toBe("0 0 10px rgba(155,161,255,.14)");
  });

  it("smooths tick width, opacity and colour over 200ms", () => {
    expect(rule(".v2-tick").transition).toBe("width 200ms var(--v2-ease), opacity 200ms var(--v2-ease), background-color 200ms var(--v2-ease)");
  });

  it("uses a single thin keyboard outline and a transitioning active pane edge", () => {
    expect(style.textContent).toContain(".v2-root :focus-visible { outline: 1px solid var(--v2-accent); outline-offset: 1px; }");
    expect(rule(".v2-root :focus-visible").outlineOffset).toBe("1px");
    expect(rule("[data-v2-pane]").transition).toContain("var(--v2-dur-3)");
    expect(rule("[data-v2-pane][data-active]").borderColor).toBe("var(--v2-active-edge)");
    // #14997: the breathe loops only in Lively; Standard holds a static accent edge.
    expect(rule('[data-vitality="lively"] [data-v2-pane][data-working]').animation).toContain("v2-breathe 2.4s");
  });

  it("disables all four animations and focus transitions under reduced motion", () => {
    const media = Array.from(style.sheet?.cssRules ?? []).filter((r): r is CSSMediaRule => r instanceof CSSMediaRule && r.conditionText === "(prefers-reduced-motion: reduce)");
    const rules = media.flatMap(r => Array.from(r.cssRules)).filter((r): r is CSSStyleRule => r instanceof CSSStyleRule);
    for (const selector of [".v2-pulse", ".v2-breathe", ".v2-sweep", ".v2-pop", "[data-v2-pane]", ".v2-composer", ".v2-composer::before", ".v2-composer::after", ".v2-tick"]) {
      const reset = rules.find(r => r.selectorText.split(",").map(s => s.trim()).includes(selector));
      expect(reset?.style.animation).toBe("none");
      expect(reset?.style.transition).toBe("none");
    }
    const tokens = rules.find(r => r.selectorText === ":root");
    expect(["instant", "fast", "base", "slow"].map(n => tokens?.style.getPropertyValue(`--v2-motion-${n}`))).toEqual(["0ms", "0ms", "0ms", "0ms"]);
    expect(rule(".v2-sweep").left).toBe("30%");
  });
});


const appearance = readFileSync(new FileURL("./appearance.css", import.meta.url), "utf8");
const theme = readFileSync(new FileURL("../theme.css", import.meta.url), "utf8");
function colour(token: string): string {
  const matches = [...`${theme}\n${appearance}`.matchAll(new RegExp(`${token}:\\s*([^;]+);`, "g"))];
  const value = matches[matches.length - 1]?.[1].trim();
  if (!value) throw new Error(`Missing colour ${token}`);
  const alias = /^var\((--[^)]+)\)$/.exec(value);
  return alias ? colour(alias[1]) : value;
}
function luminance(hex: string) {
  const channels = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255).map(s => s <= .04045 ? s / 12.92 : ((s + .055) / 1.055) ** 2.4);
  return channels[0] * .2126 + channels[1] * .7152 + channels[2] * .0722;
}
function contrast(a: string, b: string) { const x = luminance(a), y = luminance(b); return (Math.max(x, y) + .05) / (Math.min(x, y) + .05); }

it("keeps normal action text above 4.5:1 at rest, hover and press", () => {
  for (const token of ["--v2-accent-solid", "--v2-accent-solid-hover", "--v2-accent-solid-pressed", "--v2-danger-solid", "--v2-danger-hover", "--v2-danger-pressed"]) {
    expect(contrast(colour("--v2-on-accent"), colour(token)), token).toBeGreaterThanOrEqual(4.5);
  }
  expect(colour("--v2-accent-solid-hover")).toBe("#6560EA");
});

it("keeps control/focus outlines above 3:1 on panel and overlay", () => {
  for (const background of ["--v2-panel", "--v2-raised", "--v2-surface-overlay"]) {
    for (const outline of ["--v2-control-edge", "--v2-accent-text", "--v2-danger-text"]) {
      expect(contrast(colour(outline), colour(background)), `${outline} on ${background}`).toBeGreaterThanOrEqual(3);
    }
  }
});

it("adds a 2px keyboard indicator with opaque gap, growing controls and touch targets", () => {
  const sheet = document.createElement("style"); sheet.textContent = appearance; document.head.append(sheet);
  try {
    const rules = [...sheet.sheet!.cssRules].filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule);
    const focus = rules.find(rule => rule.selectorText.includes(".v2-root .v2-control:focus-visible"))!.style;
    expect(focus.outlineWidth).toBe("2px");
    expect(focus.outlineStyle).toBe("solid");
    expect(focus.outlineColor).toBe("var(--v2-accent-text)");
    expect(focus.outlineOffset).toBe("2px");
    expect(focus.boxShadow).toBe("0 0 0 2px var(--v2-panel)");
    const row = rules.find(rule => rule.selectorText === ".v2-reading-row")!.style;
    expect(row.height).toBe("auto");
    expect(row.minHeight).toBe("var(--v2-control-height)");
    const touch = [...sheet.sheet!.cssRules].find(rule => rule instanceof CSSMediaRule && rule.conditionText === "(pointer: coarse)");
    expect(touch?.cssText).toContain("44px");
  } finally { sheet.remove(); }
});

it("stops legacy/new loops for Calm and Reduce Motion but only pauses hidden arrivals", () => {
  expect(appearance).toContain('[data-motion="off"] *');
  expect(appearance).toContain('animation: none !important; transition: none !important');
  expect(appearance).toContain('@media (prefers-reduced-motion: reduce)');
  expect(appearance).toContain('[data-v2-embed] *');
  expect(appearance).toContain('[data-appearance-hidden="true"] *');
  expect(appearance).toContain('animation-play-state: paused !important');
  expect(appearance).toContain('[data-motion-visible="false"]');
});
