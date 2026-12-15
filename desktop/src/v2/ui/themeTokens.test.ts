import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const css = readFileSync(new URL("../theme.css", import.meta.url), "utf8");
const root = css.slice(css.indexOf(":root {"), css.indexOf("\n}", css.indexOf(":root {")));
const declarations = new Map([...root.matchAll(/(--v2-[a-z0-9-]+):\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));

function token(name: string): string | undefined {
  let value = declarations.get(name);
  const seen = new Set<string>();
  while (value && !seen.has(value)) {
    seen.add(value);
    const alias = /^var\((--v2-[a-z0-9-]+)\)$/.exec(value);
    if (!alias) break;
    value = declarations.get(alias[1]);
  }
  return value;
}

describe("approved theme tokens", () => {
  it("keeps the legacy surface and text names on the five-step indigo ladder", () => {
    expect(Object.fromEntries([
      "--v2-bg", "--v2-chrome", "--v2-panel", "--v2-panel-2", "--v2-raised", "--v2-hover",
      "--v2-text", "--v2-text-2", "--v2-muted", "--v2-faint", "--v2-card", "--v2-side",
      "--v2-sunken", "--v2-terminal",
    ].map(name => [name, token(name)]))).toEqual({
      "--v2-bg": "#0B0C11",
      "--v2-chrome": "#0B0C11",
      "--v2-panel": "#14151C",
      "--v2-panel-2": "#191A22",
      "--v2-raised": "#1F2030",
      "--v2-hover": "#2A2C37",
      "--v2-text": "#E6E7ED",
      "--v2-text-2": "#C9CAD1",
      "--v2-muted": "#A9AAB3",
      "--v2-faint": "#90929A",
      "--v2-card": "#191A22",
      "--v2-side": "#0B0C11",
      "--v2-sunken": "#10111A",
      "--v2-terminal": "#0F1015",
    });
  });

  it("separates solid actions, readable accent text and cyan working status", () => {
    expect(token("--v2-accent-solid")).toBe("#5C58E8");
    expect(token("--v2-on-accent")).toBe("#FFFFFF");
    expect(token("--v2-accent")).toBe("#9BA1FF");
    expect(token("--v2-link")).toBe("#9BA1FF");
    expect(token("--v2-accent-hi")).toBe("#B8BCFF");
    expect(token("--v2-working")).toBe("#3FD0E0");
    expect(token("--v2-info")).toBe("#C4C8CE");
    expect(css).not.toMatch(/#8AA8FF|rgba\(138,\s*168,\s*255/i);
  });

  it("ships the approved twelve-hue project ring in slot order", () => {
    const hues = ["#EF7D88", "#EB8656", "#D79628", "#B2A92A", "#7DB85A", "#2DC08E", "#00BFC0", "#00B6E6", "#65A7FA", "#9C96F8", "#C588E0", "#E17EB9"];
    expect(hues.map((_, slot) => token(`--v2-project-hue-${slot}`))).toEqual(hues);
  });

  it("fixes the complete type scale and line heights in the v2 theme", () => {
    const roles = ["micro", "small", "body", "base", "reading", "title", "heading", "display"];
    expect(roles.map(role => token(`--v2-type-${role}`))).toEqual(["11px", "11px", "12px", "13px", "14px", "15px", "20px", "26px"]);
    expect(roles.map(role => token(`--v2-type-${role}-line`))).toEqual(["14px", "14px", "16px", "18px", "20px", "20px", "26px", "32px"]);
    expect(css).toContain(".v2-section-label");
  });

  it("maps legacy durations to the M3 vocabulary and adds both entrance and exit easings", () => {
    expect(["instant", "fast", "base", "slow"].map(name => token(`--v2-motion-${name}`))).toEqual(["100ms", "150ms", "220ms", "350ms"]);
    expect(token("--v2-motion-working")).toBe("1800ms linear");
    expect([1, 2, 3].map(n => token(`--v2-dur-${n}`))).toEqual(["100ms", "150ms", "220ms"]);
    expect(token("--v2-ease")).toBe("cubic-bezier(.2,0,0,1)");
    expect(token("--v2-ease-enter")).toBe("cubic-bezier(.05,.7,.1,1)");
    expect(token("--v2-ease-exit")).toBe("cubic-bezier(.3,0,.8,.15)");
  });
});

function luminance(hex: string): number {
  const channels = [1, 3, 5].map(offset => {
    const value = parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
}

it("keeps reading text at least 4.5:1 on the board 35 surfaces", () => {
  for (const background of ["--v2-bg", "--v2-panel", "--v2-panel-2", "--v2-raised", "--v2-sunken", "--v2-terminal"]) {
    for (const foreground of ["--v2-text", "--v2-text-2", "--v2-muted", "--v2-faint", "--v2-accent"]) {
      const light = luminance(token(foreground)!);
      const dark = luminance(token(background)!);
      expect((light + 0.05) / (dark + 0.05), `${foreground} on ${background}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});
