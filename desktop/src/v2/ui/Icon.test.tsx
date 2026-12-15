import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { Check } from "lucide-react";
import { describe, expect, it } from "vitest";
import { Icon, type IconSize } from "./Icon";
import { BrandMark } from "../../features/fleet/BrandMark";
import { brandFor } from "../../features/fleet/brands";

const sizes: IconSize[] = [12, 14, 16, 20];
describe("icon contract", () => {
  it.each(sizes)("renders %ipx through one stroke token, with redundant art hidden", size => {
    const html = renderToStaticMarkup(<Icon icon={Check} size={size} />);
    expect(html).toContain(`width="${size}"`);
    expect(html).toContain(`height="${size}"`);
    expect(html).toContain('aria-hidden="true"');
    expect(html).toContain('stroke="currentColor"');
    expect(html).toContain("stroke-width:var(--v2-icon-stroke)");
  });

  it("fixes rendered strokes and label gaps independently of SVG scaling", () => {
    const css = readFileSync(new URL("../theme.css", import.meta.url), "utf8");
    expect(css).toContain("--v2-icon-stroke: 1.5px");
    expect(css).toContain(".v2-icon > * { vector-effect: non-scaling-stroke; }");
    for (const [size, gap] of [[12, 4], [14, 6], [16, 8], [20, 10]]) {
      expect(css).toContain(`:has(> .v2-icon[data-icon-size="${size}"]) { column-gap: ${gap}px; }`);
    }
  });

  it.each(["Claude", "Codex", "Kimi", "GLM", "DeepSeek", "Qwen"])("uses one %s brand asset at all four sizes", vendor => {
    const brand = brandFor(vendor);
    expect(brand).not.toBeNull();
    for (const size of sizes) {
      const html = renderToStaticMarkup(<BrandMark icon={vendor} size={size} />);
      expect(html).toContain(brand!.svg);
      expect(html).toContain(`width:${size}px`);
    }
  });

  it("shares aliases with the vendor record", () => {
    expect(brandFor("anthropic")?.svg).toBe(brandFor("claude")?.svg);
    expect(brandFor("GLM (Z.ai)")?.svg).toBe(brandFor("glm-5")?.svg);
  });
});
