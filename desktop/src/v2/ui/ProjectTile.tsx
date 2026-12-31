import { StatusGlyph } from "./StatusGlyph";
import { useProjectIcon } from "../../shared/ProjectIcon";
import { monogram, projectColor, projectGradient, type Presence } from "./identity";

export type ProjectTileProps = {
  name: string;
  /** Square side in px (artboards: 22 top bar, 26 rail, 34 project header). */
  size?: number;
  /** Corner dot, e.g. needs-you amber on the rail. */
  dot?: Presence;
};

/** Decorative: the button or link around it carries the accessible name. */
/** A project wears its own face when its repo ships one (an app icon, logo or touch icon, found by
 *  the Rust project_icon command); otherwise the gradient monogram. */
export function ProjectTile({ name, size = 26, dot }: ProjectTileProps) {
  const { src, broken, mark } = useProjectIcon(name);
  const radius = Math.round(size * 0.27);
  return (
    <span aria-hidden data-project-tile={name} data-art={src ? "repo" : "monogram"}
      className="relative inline-flex shrink-0 items-center justify-center font-bold text-[var(--v2-text)]"
      style={{ width: size, height: size, borderRadius: radius, background: src ? "var(--v2-raised)" : projectGradient(name),
        boxShadow: src ? undefined : `inset 0 0 0 1px ${projectColor(name)}`,
        fontSize: Math.max(9, Math.round(size * 0.37)) }}>
      {src
        ? <img src={src} alt="" draggable={false} onError={broken}
            style={{ width: size, height: size, borderRadius: radius, objectFit: "cover" }} />
        : <span className="rounded-sm bg-[var(--v2-bg)] px-0.5">{monogram(name)}</span>}
      {src && mark && <span data-logo-mark={mark} className="absolute rounded-sm font-bold"
        style={{ bottom: -2, left: -2, minWidth: 12, padding: "0 2px", fontSize: 8, lineHeight: "12px",
          color: "var(--v2-text)", background: "var(--v2-chrome)", border: `1px solid ${projectColor(name)}` }}>{mark}</span>}
      {dot && (
        <span data-dot={dot} className="absolute rounded-full"
          style={{ width: 12, height: 12, top: -3, right: -3, background: "var(--v2-chrome)", border: "1px solid var(--v2-chrome)" }}><StatusGlyph size={12} status={dot === "needs-you" ? "needs" : dot === "ready" ? "done" : dot === "offline" ? "idle" : "working"} /></span>
      )}
    </span>
  );
}
