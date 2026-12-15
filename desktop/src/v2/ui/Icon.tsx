import "../theme.css";
import type { CSSProperties } from "react";
import type { LucideIcon, LucideProps } from "lucide-react";

export type IconSize = 12 | 14 | 16 | 20;
export function iconSize(size: number): IconSize {
  return size <= 12 ? 12 : size <= 14 ? 14 : size <= 16 ? 16 : 20;
}

type IconProps = Omit<LucideProps, "size" | "strokeWidth" | "absoluteStrokeWidth" | "children"> & {
  icon: LucideIcon;
  size?: IconSize;
};

/** One rendered stroke at every size; the token also works outside the v2 shell. */
export function Icon({ icon: Glyph, size = 16, className = "", style, ...props }: IconProps) {
  const dimensions: CSSProperties = {
    ...style, width: size, height: size, flexShrink: 0, verticalAlign: "middle",
    strokeWidth: "var(--v2-icon-stroke)",
  };
  return <Glyph {...props} className={`v2-icon ${className}`} size={size} data-icon-size={size}
    style={dimensions} color="currentColor" aria-hidden="true" focusable="false" />;
}
