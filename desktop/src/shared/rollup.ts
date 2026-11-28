// Roll-up for overseer history, shared by the Overseer view and Home's Collisions pointer.
// A standing condition re-fires every dedup window, so the raw log holds many near-identical
// rows; rendering one-row-per-event reads as stuck. Lives in ONE place because it shipped in
// two before (Overseer got it, Home did not), exactly the drift the design system warns about.

/** How long a condition has held — "standing 4h" reads very differently from a bare repeated fact. */
export function lasting(ts?: number) {
  if (!ts) return "";
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 90) return "just started";
  if (s < 3600) return `standing ${Math.round(s / 60)}m`;
  if (s < 86400) return `standing ${Math.round(s / 3600)}h`;
  return `standing ${Math.round(s / 86400)}d`;
}
