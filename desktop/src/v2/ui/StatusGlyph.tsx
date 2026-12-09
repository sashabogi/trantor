export type StatusGlyphKind = "working" | "needs" | "done" | "failed" | "idle";

const LABEL = {
  working: "Working",
  needs: "Needs you",
  done: "Done",
  failed: "Failed",
  idle: "Idle or stopped",
} as const satisfies Record<StatusGlyphKind, string>;

export function StatusGlyph({ status, size = 16 }: { status: StatusGlyphKind; size?: number }) {
  return (
    <svg data-status-glyph={status} role="img" aria-label={LABEL[status]} width={size} height={size} viewBox="0 0 24 24" fill="none">
      {status === "working" && <>
        <circle cx="12" cy="12" r="10" stroke="var(--v2-working)" strokeWidth="2" opacity=".55" />
        <circle cx="12" cy="12" r="5.5" fill="var(--v2-working)" />
      </>}
      {status === "needs" && <>
        <path d="M12 2.5l10 18H2z" fill="var(--v2-warn)" stroke="var(--v2-warn)" strokeWidth="2" strokeLinejoin="round" />
        <path d="M12 9v5.5M12 17.2v.3" stroke="var(--v2-warn-ink)" strokeWidth="2.2" strokeLinecap="round" />
      </>}
      {status === "done" && <>
        <circle cx="12" cy="12" r="10.5" fill="var(--v2-ok)" />
        <path d="M7 12.5l3.2 3.2L17 8.8" stroke="var(--v2-ok-ink)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </>}
      {status === "failed" && <>
        <rect x="3.5" y="3.5" width="17" height="17" rx="3" transform="rotate(45 12 12)" fill="var(--v2-bad)" />
        <path d="M8.8 8.8l6.4 6.4M15.2 8.8l-6.4 6.4" stroke="var(--v2-bad-ink)" strokeWidth="2.4" strokeLinecap="round" />
      </>}
      {status === "idle" && <circle cx="12" cy="12" r="9.5" stroke="var(--v2-muted)" strokeWidth="2" strokeDasharray="3.2 3" />}
    </svg>
  );
}
