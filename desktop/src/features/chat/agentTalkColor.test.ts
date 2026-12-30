// #18959: every text on a card reads at 4.5 to 1 or more on each of the eight project colours, by the shares in the CSS.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { PROJECT_HUE_RING } from "../../v2/ui/identity";

const theme = readFileSync("src/v2/theme.css", "utf8"), css = readFileSync("src/features/chat/agentTalk.css", "utf8");
type Rgb = [number, number, number];
const token = (name: string): Rgb => {
  const value = new RegExp(`${name}:\\s*([^;]+);`).exec(theme)![1].trim();
  const alias = /^var\((--[\w-]+)\)$/.exec(value);
  const part = (from: number) => parseInt(value.slice(from, from + 2), 16);
  return alias ? token(alias[1]) : [part(1), part(3), part(5)];
};
const mix = (a: Rgb, share: number, b: Rgb): Rgb => { const part = (i: 0 | 1 | 2) => a[i] * share + b[i] * (1 - share); return [part(0), part(1), part(2)]; };
const light = (c: Rgb) => c.map(v => v / 255).map(v => v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [.2126, .7152, .0722][i], 0);
const contrast = (a: Rgb, b: Rgb) => { const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x); return (hi + .05) / (lo + .05); };
const share = (rule: string) => Number(new RegExp(`${rule.replace(".", "\\.")} \\{[^}]*?(?:background|color): color-mix\\(in srgb, var\\(--talk\\) (\\d+)%`).exec(css.replace(/border: [^;]+;/g, ""))![1]) / 100;

const hues = PROJECT_HUE_RING.filter(slot => !slot.reserved).map(slot => slot.color.slice(4, -1));
it("has the eight project colours", () => expect(hues).toHaveLength(8));
it.each(hues)("%s", name => {
  const hue = token(name), bg = token("--v2-bg"), who = mix(hue, share(".talk-name"), [255, 255, 255]);
  for (const card of [mix(hue, share(".talk-card"), bg), mix(hue, share(".talk-card-line:hover"), bg)]) {
    for (const text of [who, token("--v2-text"), token("--v2-text-2"), token("--v2-warn")]) expect(contrast(text, card)).toBeGreaterThanOrEqual(4.5);
  }
  expect(contrast(who, bg)).toBeGreaterThanOrEqual(4.5);
});
