import type { ComponentPropsWithoutRef } from "react";
import "./appearance.css";

type NavRowProps = ComponentPropsWithoutRef<"button"> & { selected?: boolean };

/** Selection has one shared treatment: accent tint and a leading bar. */
export function NavRow({ selected = false, className = "", ...props }: NavRowProps) {
  return <button type="button" {...props} data-selected={selected || undefined}
    className={`v2-control v2-nav-row ${className}`} />;
}
