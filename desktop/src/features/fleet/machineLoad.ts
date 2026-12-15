/** The heartbeat already divides one-minute load by logical cores. Keep overload visible:
 * 100% means one runnable task per core, not a cap on CPU utilisation. */
export const MACHINE_LOAD_DESCRIPTION = "One-minute load divided by logical cores. 100% means one runnable task per core; overload can exceed 100%.";
export const MACHINE_LOAD_WARN_PCT = 100;
export function machineLoad(pct: number) {
  const known = Number.isFinite(pct) && pct >= 0;
  return {
    text: known ? `${Math.round(pct)}%` : "unavailable",
    value: known ? Math.round(pct) : null,
    fill: known ? Math.min(100, pct) : 0,
    color: !known ? "var(--v2-muted)" : pct > MACHINE_LOAD_WARN_PCT ? "var(--v2-warn)" : "var(--v2-ok)",
  };
}
