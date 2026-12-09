/** Static geometry is intentional: loading remains legible in Calm and Reduce Motion. */
export function Skeleton({ lines = 3, className = "" }: { lines?: number; className?: string }) {
  return <div aria-hidden="true" className={`flex flex-col gap-2 ${className}`}>
    {Array.from({ length: Math.max(1, Math.min(20, Math.floor(lines) || 1)) }, (_, index) => <div key={index}
      className="h-4 rounded-md bg-[var(--v2-raised)]" style={{ width: index === lines - 1 ? "65%" : "100%" }} />)}
  </div>;
}
