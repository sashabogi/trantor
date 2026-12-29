import { ChevronDown, ChevronRight } from "lucide-react";
import { Icon } from "../ui/Icon";
import { useEffect, useState } from "react";
import type { BalanceRow } from "../../features/fleet/balanceChips";
import { chipFrom, epochMs, money, untilLong } from "../../features/fleet/balanceChips";
import { BrandMark } from "../../features/fleet/BrandMark";
import {
  metricsFor, resetLabel, rowState, ROSTER_COPY, timeAgo, usageTone, worstFirst,
  type UsageMetric,
} from "../../features/fleet/usageRoster";

const TONE_COLOR = {
  ok: "var(--v2-text)",
  warn: "var(--v2-warn)",
  fail: "var(--v2-bad)",
} as const;

function soonestReset(ms: UsageMetric[], now: number): string | null {
  let best: string | null = null;
  let bestMs = Infinity;
  for (const m of ms) {
    const t = epochMs(m.resetAt);
    if (t != null && t < bestMs) {
      bestMs = t;
      best = untilLong(m.resetAt, now);
    }
  }
  return best;
}

function rowSummary(e: BalanceRow, state: ReturnType<typeof rowState>, ms: UsageMetric[], now: number) {
  if (e.provider === "agy" && !e.ok) return { text: e.reason === "not_logged_in" ? "Sign in" : "quota unknown", color: "var(--v2-muted)" };
  if (state !== "usage") {
    return {
      text: ROSTER_COPY[state],
      color: state === "error" ? "var(--v2-bad)" : "var(--v2-muted)",
    };
  }
  if (e.kind === "prepaid" && e.remaining != null) {
    return { text: `${money(e.remaining, e.currency)} left`, color: e.low ? "var(--v2-warn)" : "var(--v2-text)" };
  }
  const tight = ms.reduce<UsageMetric | null>((acc, m) => (m.pct != null && (acc?.pct == null || m.pct > acc.pct) ? m : acc), null);
  if (tight?.pct != null) {
    const reset = soonestReset(ms, now);
    return {
      text: `${Math.round(tight.pct)}% used${reset ? ` · resets ${reset}` : ""}`,
      color: TONE_COLOR[usageTone(tight.pct)],
    };
  }
  return { text: e.provider === "agy" ? "quota unknown" : "no usage data", color: "var(--v2-muted)" };
}

function detailPairs(e: BalanceRow, ms: UsageMetric[], snapshotTs: number, now: number): Array<{ k: string; v: string; color?: string }> {
  const out: Array<{ k: string; v: string; color?: string }> = [];
  if (!e.ok) {
    out.push({ k: "Status", v: e.error ? `unreachable: ${e.error}` : "unreachable", color: "var(--v2-bad)" });
  }
  if (e.ok && e.kind === "prepaid" && e.remaining != null) {
    const sym = e.currency === "CNY" ? "¥" : e.currency === "EUR" ? "€" : "$";
    out.push({ k: "Balance", v: `${sym}${e.remaining.toFixed(2)}` });
    if (e.usage != null) out.push({ k: "Used", v: money(e.usage, e.currency) });
    if (e.limit != null) out.push({ k: "Limit", v: money(e.limit, e.currency) });
  }
  if (e.kind === "windows" || e.kind === "quota") {
    for (const m of ms) {
      if (m.pct == null && e.provider !== "agy") continue;
      const r = resetLabel(m.resetAt, now);
      const resetPart = r ? ` · ${r.toLowerCase()}` : e.provider === "agy" ? " · reset unknown" : "";
      const label = m.label === "weekly" ? "Weekly, all models"
        : m.label === "5-hour window" ? "Session (5h)"
        : m.scoped ? `Weekly, ${m.label}` : m.label;
      out.push({ k: label, v: `${m.pct == null ? "usage unknown" : `${Math.round(m.pct)}% used`}${resetPart}`, color: m.pct == null ? "var(--v2-muted)" : TONE_COLOR[usageTone(m.pct)] });
    }
  }
  if (e.plan) out.push({ k: "Plan", v: e.plan });
  if (e.unlimited) out.push({ k: "Billing", v: "unlimited" });
  if (e.via) out.push({ k: "Signed in", v: e.via });
  if (snapshotTs > 0) out.push({ k: "Read", v: timeAgo(now - snapshotTs) });
  return out;
}

export function UsagePopover({ rows, snapshotTs, onOpenUsage, onClose }: {
  rows: BalanceRow[];
  snapshotTs: number;
  onOpenUsage: () => void;
  onClose: () => void;
}) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    const onKey = (ev: KeyboardEvent) => { if (ev.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => { clearInterval(t); window.removeEventListener("keydown", onKey); };
  }, [onClose]);

  const ordered = worstFirst(rows);
  const fresh = snapshotTs > 0;
  const toggle = (key: string) => setExpanded(prev => ({ ...prev, [key]: !prev[key] }));

  return (
    <>
      <div data-popover-backdrop="usage" className="fixed inset-0 z-40" onClick={onClose} aria-hidden />
      <div
        role="dialog"
        aria-label="Usage"
        data-popover="usage"
        className="fixed bottom-8 left-3 z-50 w-[440px] max-w-[calc(100vw-24px)] rounded-lg border border-[var(--v2-edge-2)] bg-[var(--v2-surface-card)] text-[var(--v2-text)] shadow-[var(--v2-shadow-menu-up)]"
      >
        <div className="flex items-center gap-2 px-3 pb-1.5 pt-3">
          <span className="text-v2-body font-semibold">Usage</span>
          <span className="text-v2-small text-[var(--v2-muted)]">all agents · worst first</span>
          <span className="flex-1" />
          <button
            type="button"
            onClick={() => { onClose(); onOpenUsage(); }}
            className="border-0 bg-transparent text-v2-small text-[var(--v2-link)] hover:text-[var(--v2-accent-hi)]"
          >
            Usage and costs
          </button>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close usage"
            className="border-0 bg-transparent text-v2-small text-[var(--v2-muted)] hover:text-[var(--v2-text)]"
          >
            Close
          </button>
        </div>
        {!ordered.length && (
          <div className="px-3 py-3 text-v2-body text-[var(--v2-muted)]">
            {fresh ? "No plans reported yet." : "Waiting for the first snapshot."}
          </div>
        )}
        <div className="max-h-[60vh] overflow-y-auto pb-1.5">
          {ordered.map(e => {
            const state = rowState(e, fresh);
            const ms = metricsFor(e);
            const open = !!expanded[e.provider];
            const c = chipFrom(e, { snapshotTs, now });
            const summary = rowSummary(e, state, ms, now);
            const details = open ? detailPairs(e, ms, snapshotTs, now) : [];
            return (
              <div key={e.provider} data-usage-row={e.provider}>
                <button
                  type="button"
                  aria-expanded={open}
                  onClick={() => toggle(e.provider)}
                  className="flex w-full items-center gap-2.5 border-0 bg-transparent px-3 py-2 text-left text-v2-base font-medium text-[var(--v2-text)] hover:bg-[var(--v2-row-hover)]"
                >
                  <Icon icon={open ? ChevronDown : ChevronRight} size={14} className="text-[var(--v2-muted)]" />
                  <BrandMark
                    icon={c?.icon ?? null}
                    mono={c?.mono ?? e.provider.slice(0, 2).toUpperCase()}
                    hue={c?.hue ?? "var(--v2-muted)"}
                    fg={c?.fg ?? "var(--v2-ink)"}
                  />
                  <span className="min-w-0 truncate">{c?.label ?? e.label ?? e.provider}</span>
                  <span className="flex-1" />
                  <span className="v2-mono shrink-0 text-v2-small font-medium" style={{ color: summary.color }}>
                    {summary.text}
                  </span>
                </button>
                {open && (
                  <div data-usage-detail={e.provider} className="flex flex-col gap-1.5 pb-2.5 pl-[38px] pr-3 pt-0.5 text-v2-body text-[var(--v2-muted)]">
                    {details.map((d, i) => (
                      <div key={`${d.k}-${i}`} className="flex justify-between gap-3">
                        <span>{d.k}</span>
                        <b className="v2-mono text-v2-small font-medium" style={{ color: d.color ?? "var(--v2-text)" }}>{d.v}</b>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
