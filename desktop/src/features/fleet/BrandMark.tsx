import { brandFor, type Brand } from "./brands";
import type { IconSize } from "../../v2/ui/Icon";

type MarkPaths = { viewBox: string; paths: string[]; evenodd: boolean };
const markCache = new Map<string, MarkPaths>();
/** The path data of a brand's bundled SVG, so the mark can sit on the visor in white. */
function markOf(svg: string): MarkPaths {
  const hit = markCache.get(svg);
  if (hit) return hit;
  const viewBox = /viewBox="([^"]+)"/.exec(svg)?.[1] ?? "0 0 24 24";
  const paths = [...svg.matchAll(/<path[^>]*?\sd="([^"]+)"/g)].map(m => m[1]);
  const made = { viewBox, paths, evenodd: /fill-rule="evenodd"/.test(svg) };
  markCache.set(svg, made);
  return made;
}

type BrandMarkProps = {
  placement?: { x: number; y: number; size: number };
  brand?: Brand;
  icon?: string | null;
  size?: IconSize;
  mono?: string;
  hue?: string;
  fg?: string;
};

/** All vendor identities use the same bundled registry; unknown providers keep their monogram. */
export function BrandMark({ brand, icon, size = 14, mono = "?", hue, fg, placement }: BrandMarkProps) {
  const mark = brand ?? (icon ? brandFor(icon) : null);
  if (mark && placement) {
    const art = markOf(mark.svg);
    return <svg className="mk" x={placement.x} y={placement.y} width={placement.size} height={placement.size}
      viewBox={art.viewBox} fillRule={art.evenodd ? "evenodd" : undefined} aria-hidden>
      {art.paths.map(d => <path key={d} d={d} />)}
    </svg>;
  }
  if (mark) return <span className="inline-flex shrink-0" data-brand={mark.label} aria-hidden
    style={{ color: mark.hex, fontSize: size, width: size, height: size, lineHeight: 0 }}
    dangerouslySetInnerHTML={{ __html: mark.svg }} />;
  return <span aria-hidden data-brand={icon ?? mono} className="inline-flex shrink-0 items-center justify-center rounded-full font-semibold"
    style={{ width: size, height: size, fontSize: 7, background: hue, color: fg }}>{mono}</span>;
}
