// Fleet balance chips: pure formatting turning a /balances row into one header chip. All decision
// logic lives here, not in the strip component, and mirrors lib/balances.mjs (symbols, reset
// short-forms, kind shapes) so the header and the CLI agree on what a row means. Named brand marks
// identify providers; stale snapshots dim, and a dead-provider zombie row hides entirely.
import type { BalanceEntry } from "../../shared/api/client";
import { dictGet } from "../../shared/dict";

// The hub's /balances rows carry more than the client's conservative BalanceEntry declares: fetch
// adapters spread the raw provider payload (usage/limit/resetTime/via/unlimited/windows) into
// each entry before POSTing. The boundary cast widens once, here, never scattered through the
// formatter; kind also widens since the frozen client type predates the Claude "windows" row.
export type BalanceWindow = {
  name: string;
  usedPct?: number | null;
  resetsAt?: number | string | null;
  locked?: string | boolean | null;
  scoped?: boolean;
  observedAt?: number | null;
  ageMs?: number | null;
  stale?: boolean;
};

export type BalanceChipSegment = {
  name: string;
  text: string;
  age: string | null;
  stale: boolean;
};

// Claude Code's prompt_cache stats as the hub stores them (statusline sidechannel).
export type PromptCacheStats = {
  warm?: boolean;
  hitRatio?: number | null;
  misses?: number | null;
  lastMissCause?: string | null;
};

export type BalanceRow = Omit<BalanceEntry, "kind" | "plan"> & {
  plan?: string | null;
  promptCache?: PromptCacheStats | null;
  kind: BalanceEntry["kind"] | "windows";
  usage?: number | null;
  limit?: number | null;
  resetTime?: number | string | null;
  via?: string;
  unlimited?: boolean;
  detail?: string;
  error?: string;
  windows?: BalanceWindow[];
  // #17509 — the collector's last-good marker (lib/balance-publish.mjs): the live probe failed and
  // this row is the last reading that worked, republished under a FRESH snapshot ts, so the
  // snapshot's own age says nothing about it. `reason` is the adapter's machine-readable skip cause.
  stale?: boolean;
  observedAt?: number | null;
  ageMs?: number | null;
  probeError?: string | null;
  reason?: string | null;
};

export type ChipTone = "ok" | "warn" | "fail";

export type BalanceChip = {
  key: string;
  label: string;  // canonical provider name shown after the mark
  mono: string;   // monogram fallback for providers without a vendored brand mark
  icon: string | null; // BRAND_PATHS key — the real brand glyph (#5570, the Orca standard)
  hue: string;    // brand hue — tints the mark
  fg: string;     // monogram text color (fallback rendering only)
  value: string;  // Orca segments: "8% used 4h 32m · 30% used 3d 2h · 37% used Fable"
  segments?: BalanceChipSegment[];
  barPct: number | null; // micro progress bar fill (used%) — null hides the bar
  tone: ChipTone; // brightness/tint class: ok = full text brightness, warn/fail = status tint
  stale: boolean; // snapshot older than 30 min → dim the chip + "as of" in the tooltip
  tooltip: string; // full label, exact numbers, staleness line, and the key source
};

export type ChipOpts = { now?: number; snapshotTs?: number };

// Chip staleness / zombie thresholds (mirror the CLI's sense of "left"):
const STALE_DIM_MS = 30 * 60 * 1000;          // dim + "as of" once the snapshot is half an hour old
const ZOMBIE_HIDE_MS = 24 * 3600 * 1000;      // a gemini zombie row hides once the snapshot is a day old
const LOW_QUOTA_PCT = 15;                     // mirrors lib/balances.mjs DEFAULT_LOW_QUOTA_PCT

// Each provider gets a small circular monogram in its brand hue (operator-chosen): Claude
// terracotta, OpenAI teal-ish for Codex, DeepSeek blue, GLM indigo, Kimi dark, OpenRouter violet.
// Real brand marks (brands.ts, vendored) tinted in the brand hue; the monogram survives only
// as the fallback for providers without a vendored glyph.
type BrandStyle = { label: string; mono: string; icon: string | null; hue: string; fg: string };
const BRAND = {
  claude:     { label: "Claude",     mono: "Cl", icon: "claude",     hue: "#D97757", fg: "#1c110b" },
  anthropic:  { label: "Claude",     mono: "Cl", icon: "claude",     hue: "#D97757", fg: "#1c110b" },
  codex:      { label: "Codex",      mono: "Cx", icon: "codex",      hue: "#E4E4E7", fg: "#0a1a18" },
  openai:     { label: "Codex",      mono: "Cx", icon: "codex",      hue: "#E4E4E7", fg: "#0a1a18" },
  deepseek:   { label: "DeepSeek",   mono: "DS", icon: "deepseek",   hue: "#4D6BFE", fg: "#eef1ff" },
  zai:        { label: "GLM",        mono: "GL", icon: "glm",        hue: "#6366F1", fg: "#eef0ff" },
  glm:        { label: "GLM",        mono: "GL", icon: "glm",        hue: "#6366F1", fg: "#eef0ff" },
  zhipu:      { label: "GLM",        mono: "GL", icon: "glm",        hue: "#6366F1", fg: "#eef0ff" },
  kimi:       { label: "Kimi",       mono: "Ki", icon: "kimi",       hue: "#C9C9CF", fg: "#f2f2f5" },
  moonshot:   { label: "Kimi",       mono: "MS", icon: "kimi",       hue: "#C9C9CF", fg: "#f2f2f5" },
  agy:        { label: "Gemini",     mono: "Ge", icon: "gemini",     hue: "#8E75B2", fg: "#eef0ff" },
  gemini:     { label: "Gemini",     mono: "Ge", icon: null,         hue: "#8A8A92", fg: "#1a1a1e" },
  openrouter: { label: "OpenRouter", mono: "OR", icon: "openrouter", hue: "#8B5CF6", fg: "#f1ecff" },
  qwen:       { label: "Qwen",       mono: "Qw", icon: "qwen",       hue: "#6336E7", fg: "#eef0ff" },
} satisfies Record<string, BrandStyle>;

// Shared with the Usage popover (usageRoster.ts) so the chip and the drill-in can never
// disagree about what a window is called.
export const WINDOW_LABEL = { "5h": "5-hour window", "7d": "weekly" } satisfies Record<string, string>;

const SYMBOL = { USD: "$", CNY: "¥", EUR: "€" } satisfies Record<string, string>;

// Shared with the Usage popover's prepaid drill-in lines.
export function money(v: number, currency?: string): string {
  return `${dictGet(SYMBOL, currency ?? "USD") ?? "$"}${v.toFixed(1)}`;
}

// Reset times arrive as epoch ms, epoch SECONDS (Claude Code's statusline) or an ISO string; this
// decodes once. Below 1e12 a number is seconds, else 1970 reads as a past reset ("used now", #13919).
const SECONDS_CEILING = 1e12;
export function epochMs(t: number | string | null | undefined): number | null {
  if (t == null || t === "") return null;
  const n = Number(t);
  const ms = Number.isFinite(n) ? (n < SECONDS_CEILING ? n * 1000 : n) : new Date(t).getTime();
  return !ms || Number.isNaN(ms) ? null : ms;
}

/** A window whose reset is known and already behind us has rolled over: its percent is history. */
export function isExpired(w: { resetsAt?: number | string | null; scoped?: boolean }, now = Date.now()): boolean {
  const ms = epochMs(w.resetsAt);
  return ms != null && ms <= now;
}

// Reset-time short form, mirrored from lib/balances.mjs fmtReset so chip and CLI agree: under an
// hour "25m", under 48h "5h", beyond "3d". A reset already behind us has no countdown (null): its
// window rolled over and the percent beside it is history — never "soon" (#17509).
function resetShort(t: number | string | null | undefined, now = Date.now()): string | null {
  const ms = epochMs(t);
  if (ms == null || ms <= now) return null;
  const hrs = (ms - now) / 3600e3;
  if (hrs < 1) return `${Math.max(1, Math.round(hrs * 60))}m`;
  if (hrs < 48) return `${Math.round(hrs)}h`;
  return `${Math.round(hrs / 24)}d`;
}

/** The reset line a quota chip prints: "resets in 5h" while the reset is ahead, "reset time passed"
 *  once its window rolled over (the percent is history), "reset unknown" when the row names none. */
export function resetLine(t: number | string | null | undefined, now = Date.now()): string {
  const short = resetShort(t, now);
  if (short) return `resets in ${short}`;
  return epochMs(t) == null ? "reset unknown" : "reset time passed";
}

/** The collector's last-good marker on a row (#17509): the live probe failed and this is the last
 *  reading that worked, so its own observation dates it — the snapshot ts is fresh. */
export function isKeptReading(e: BalanceRow): boolean { return Boolean(e.probeError); }

export function rowAgeMs(e: BalanceRow, now = Date.now()): number | null {
  if (e.observedAt != null && Number.isFinite(e.observedAt)) return Math.max(0, now - e.observedAt);
  if (e.ageMs != null && Number.isFinite(e.ageMs)) return Math.max(0, e.ageMs);
  return null;
}

/** A kept reading past the footer's stale horizon, or past its own window's reset, describes a
 *  window that is over: it is the probe failure it carries, not a number (mirrors lib/balances.mjs
 *  keptReadingExpired — a Mac read "98% used" for three days off one). Undatable means expired. */
export function isKeptReadingDead(e: BalanceRow, now = Date.now()): boolean {
  if (!isKeptReading(e)) return false;
  const observedAt = e.observedAt;
  if (observedAt == null || !Number.isFinite(observedAt) || now - observedAt > STALE_DIM_MS) return true;
  if (e.kind !== "quota") return false;
  const reset = epochMs(e.resetTime);
  return reset != null && reset <= now;
}

// The Orca-standard time-remaining: two units, largest first — "1h 45m", "5d 4h", "12m".
// This is what sits beside "N% used" in the status bar, so it reads as a countdown, not a date.
// A reset already past returns null, never "now": a countdown at zero is not a window (#13919).
export function untilLong(t: number | string | null | undefined, now = Date.now()): string | null {
  const ms = epochMs(t);
  if (ms == null) return null;
  let mins = Math.floor((ms - now) / 60000);
  if (mins <= 0) return null;
  const d = Math.floor(mins / 1440); mins -= d * 1440;
  const h = Math.floor(mins / 60); const m = mins - h * 60;
  if (d > 0) return h > 0 ? `${d}d ${h}h` : `${d}d`;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

// "as of 2h ago" — the staleness line a stale snapshot earns. Exported because the 2.0 footer
// prints the same age beside the chips (#14055): one formatter, no drift between bar and tooltip.
export function agoLabel(ms: number): string {
  const mins = Math.round(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.round(ms / 3600000);
  if (hrs < 48) return `${hrs}h`;
  return `${Math.round(hrs / 24)}d`;
}

/** "prompt cache 94% hit (warm)" for the Claude chip tooltip; empty when the hub has no ratio yet. */
export function promptCacheLine(pc: PromptCacheStats | null | undefined): string {
  if (pc?.hitRatio == null) return "";
  const cause = !pc.warm && pc.lastMissCause ? `, last miss: ${pc.lastMissCause.replace(/_/g, " ")}` : "";
  return `prompt cache ${Math.round(pc.hitRatio * 100)}% hit (${pc.warm ? "warm" : "cold"}${cause})`;
}

export function windowAgeMs(w: { observedAt?: number | null; ageMs?: number | null }, now = Date.now()): number | null {
  if (w.observedAt != null && Number.isFinite(w.observedAt)) return Math.max(0, now - w.observedAt);
  if (w.ageMs != null && Number.isFinite(w.ageMs)) return Math.max(0, w.ageMs);
  return null;
}

export function isWindowStale(w: { observedAt?: number | null; ageMs?: number | null; stale?: boolean }, now = Date.now()): boolean {
  if (w.observedAt != null && Number.isFinite(w.observedAt)) return Math.max(0, now - w.observedAt) > STALE_DIM_MS;
  if (w.ageMs != null && Number.isFinite(w.ageMs)) return w.stale === true || Math.max(0, w.ageMs) > STALE_DIM_MS;
  return w.stale === true;
}

export function windowAgeLabel(ms: number): string {
  const clamped = Math.max(0, ms);
  if (clamped < 60_000) return `${Math.floor(clamped / 1000)}s ago`;
  return `${agoLabel(clamped)} ago`;
}

// A windows row reads as Orca's footer does: one segment per window, "N% used <time-left>",
// and a model-SCOPED window shows its scope's name instead of a countdown ("37% used Fable" —
// the time matches the weekly anyway). Tone from LOW (remaining < LOW_QUOTA_PCT) or locked.
type WindowsInfo = { value: string; segments: BalanceChipSegment[]; barPct: number | null; tone: ChipTone; stale: boolean; tooltip: string };
function windowsInfo(e: BalanceRow, now: number): WindowsInfo {
  const all = (e.windows ?? []).filter(Boolean);
  // An expired window (reset already past) has rolled over; its old percent says nothing about
  // now, so it drops out of the chip. When every window has expired the chip says so plainly.
  const wins = all.filter(w => !isExpired(w, now));
  const seg = (w: BalanceWindow): BalanceChipSegment | null => {
    if (e.provider === "agy" && (w.usedPct == null || epochMs(w.resetsAt) == null)) {
      const used = w.usedPct == null ? "usage unknown" : `${Math.round(w.usedPct)}% used`;
      const reset = untilLong(w.resetsAt, now);
      return { name: w.name, text: `${w.name} ${used} · ${reset ? `resets in ${reset}` : "reset unknown"}`, age: null, stale: isWindowStale(w, now) };
    }
    if (w.usedPct == null) return null;
    const used = `${Math.round(w.usedPct)}% used`;
    const base = (w.scoped || !dictGet(WINDOW_LABEL, w.name))
      ? `${used} ${w.name}`
      : (() => { const t = untilLong(w.resetsAt, now); return t ? `${used} ${t}` : used; })();
    const ageMs = windowAgeMs(w, now);
    const age = ageMs != null ? windowAgeLabel(ageMs) : null;
    const stale = isWindowStale(w, now);
    return { name: w.name, text: age ? `${base} · ${age}` : base, age, stale };
  };
  const segments = wins.map(seg).filter((s): s is BalanceChipSegment => s != null);
  const value = segments.length ? segments.map(s => s.text).join(" · ") : all.length && !wins.length ? "no active window" : "?";
  // The bar shows the BINDING window: the highest use among the live ones, not whichever came first.
  const binding = bindingWindow(wins);
  const barPct = binding ? Math.round(binding.usedPct ?? 0) : null;
  const locked = wins.some(w => w.locked);
  const low = !locked && wins.some(w => w.usedPct != null && (100 - w.usedPct) < LOW_QUOTA_PCT);
  const tone: ChipTone = locked ? "fail" : low ? "warn" : "ok";
  const stale = segments.length > 0 && segments.every(s => s.stale);
  const parts = all.map(w => {
    const label = dictGet(WINDOW_LABEL, w.name) ?? `${w.name} window`;
    if (isExpired(w, now)) return `${label}: no active window`;
    const used = w.usedPct != null ? `${Math.round(w.usedPct)}% used` : "usage unknown";
    const rs = resetShort(w.resetsAt, now);
    const rl = rs ? `resets in ${rs}` : "";
    const ageMs = windowAgeMs(w, now);
    const al = ageMs != null ? windowAgeLabel(ageMs) : "";
    const st = isWindowStale(w, now) ? "stale" : "";
    const meta = [rl, al, st].filter(Boolean).join(", ");
    const lk = w.locked ? " · LOCKED" : "";
    return `${label} ${used}${meta ? `, ${meta}` : ""}${lk}`;
  });
  return { value, segments, barPct, tone, stale, tooltip: parts.join(" · ") || "windows unknown" };
}

/** The window that binds first: highest used percent among windows that report one. */
export function bindingWindow<W extends { usedPct?: number | null }>(wins: W[]): W | null {
  const metered = wins.filter(w => w.usedPct != null);
  return metered.length ? metered.reduce((a, b) => ((b.usedPct ?? 0) > (a.usedPct ?? 0) ? b : a)) : null;
}

// A stale snapshot (ts older than 30 min) dims the strip AND earns a tooltip line; a gemini zombie
// row disappears entirely once the snapshot is a day old.
export function isStale(snapshotTs: number, now = Date.now()): boolean {
  return snapshotTs > 0 && now - snapshotTs > STALE_DIM_MS;
}

export function isZombie(e: BalanceRow, snapshotTs: number, now = Date.now()): boolean {
  if (e.provider === "agy") return false;
  // Gemini's CLI was retired: a gemini row is ALWAYS a ghost (a stale profile
  // entry the hub faithfully reconciled), never a live seat. Hide it outright; the old
  // 24h-staleness rule let a fresh snapshot resurrect it.
  if (e.provider === "gemini") return true;
  return snapshotTs > 0 && now - snapshotTs > ZOMBIE_HIDE_MS && e.kind === "subscription" && !e.plan;
}

// Brightness/tone class: ok = the VALUE reads at full text brightness; warn/fail carry the status
// tint. Muted stays reserved for the icon/label in the component.
export function toneClass(tone: ChipTone): string {
  if (tone === "warn") return "text-[var(--color-tr-warn)]";
  if (tone === "fail") return "text-[var(--color-tr-fail)]";
  return "text-[var(--color-tr-text)]";
}

// Chip order: Claude (windows) first, then prepaid $ rows, then quota rows, then plan rows.
const KIND_ORDER = { windows: 0, prepaid: 1, quota: 2, subscription: 3 } satisfies Record<string, number>;

export function sortRows(rows: BalanceRow[]): BalanceRow[] {
  return [...rows].sort((a, b) => (dictGet(KIND_ORDER, a.kind) ?? 4) - (dictGet(KIND_ORDER, b.kind) ?? 4));
}

export function chipFrom(e: BalanceRow, opts: ChipOpts = {}): BalanceChip | null {
  const now = opts.now ?? Date.now();
  const snap = opts.snapshotTs ?? 0;
  if (isZombie(e, snap, now)) return null;

  // A usage row may arrive without a label or provider (the provider registry's rows carry the
  // name one level up, #6391); a chip never throws over a missing name.
  const name = e.label ?? e.provider ?? "?";
  const brand = dictGet(BRAND, e.provider ?? "")
    ?? { label: name, mono: name.slice(0, 2).toUpperCase(), icon: null, hue: "#8A8A92", fg: "#1a1a1e" };
  const full = e.provider === "agy" ? brand.label : name;
  let value = "?";
  let segments: BalanceChipSegment[] | undefined;
  let barPct: number | null = null;
  let tone: ChipTone = "ok";
  let windowsStale = false;
  let detail: string;

  // #17509 — a kept last-good reading that outlived its window: the probe failure it carries is
  // the truth, rendered like a failed row, with the age of the number it replaced beside it.
  const keptDead = e.ok && isKeptReadingDead(e, now);
  const keptAge = isKeptReading(e) ? rowAgeMs(e, now) : null;
  // The adapter's skip cause names the state in the bar itself: a dead Kimi login must not hide
  // behind a bare "?" the operator has to hover.
  const unreadValue = e.provider === "agy" ? e.reason === "not_logged_in" ? "Sign in" : "quota unknown"
    : e.reason === "token_expired" ? "token expired" : "?";

  if (!e.ok) {
    detail = e.error ? `error: ${e.error}` : "unreachable";
    tone = "fail";
    value = unreadValue;
  } else if (keptDead) {
    detail = `error: ${e.probeError}${keptAge != null ? ` · last good reading ${agoLabel(keptAge)} ago` : ""}`;
    tone = "fail";
    value = unreadValue;
  } else if (e.kind === "windows") {
    const w = windowsInfo(e, now);
    value = w.value; barPct = w.barPct; tone = w.tone; detail = w.tooltip;
    if (w.segments.length) segments = w.segments;
    windowsStale = w.stale;
    const pcLine = promptCacheLine(e.promptCache);
    if (pcLine) detail += ` · ${pcLine}`;
  } else if (e.kind === "quota") {
    if (e.remainingPct != null) {
      // The bar and the words agree with the windows rows: USED, counting up (Orca's read). The
      // countdown drops out once the reset is behind us; the tooltip then says the window rolled
      // over instead of "soon" (#17509).
      const usedPct = Math.max(0, Math.min(100, 100 - Math.round(e.remainingPct)));
      const t = untilLong(e.resetTime, now);
      value = `${usedPct}% used${t ? ` ${t}` : ""}`;
      barPct = usedPct;
      detail = `${Math.round(e.remainingPct)}% left · ${resetLine(e.resetTime, now)}`;
      if (e.low) tone = "warn";
    } else if (e.provider === "kimi") {
      value = "usage unread";
      tone = "warn";
      detail = e.detail || "usage unread";
    } else if (e.detail) {
      // #7413 — the adapter said why the number is missing (qwen can only read the wall): an
      // active plan is not an unknown gauge. The tooltip is the adapter's line, minus its brackets.
      value = /\bactive\b/i.test(e.detail) ? "active" : "?";
      detail = e.detail.replace(/\s*\(([^)]*)\)\s*$/, " · $1");
    } else {
      detail = "quota unknown";
    }
  } else if (e.kind === "subscription") {
    // rows with no numbers (Codex subscription, plan-only rows): icon + "plan" — small, honest,
    // never a fake number.
    const p = (e.plan ?? "").trim();
    value = "plan";
    detail = p ? `subscription · ${p}` : "subscription";
  } else if (e.unlimited) {
    value = "∞";
    detail = "unlimited — nothing to refill";
  } else if (e.remaining == null) {
    detail = "balance unknown";
  } else {
    value = money(e.remaining, e.currency);
    const parts = [`${money(e.remaining, e.currency)} left`];
    if (e.usage != null) parts.push(`${money(e.usage, e.currency)} used`);
    if (e.limit != null) parts.push(`${money(e.limit, e.currency)} limit`);
    detail = parts.join(" · ");
    if (e.low) tone = "warn";
  }

  const via = e.via ? ` · via ${e.via}` : "";
  const snapStale = isStale(snap, now);
  // A kept reading dims on ITS age: the snapshot ts beside it is rewritten on every collector tick,
  // so a three-day-old "2% left" arrived looking fresh (#17509). While it is still datable and
  // inside the horizon the number stays, dated, with the reason the live read failed.
  const rowStale = keptAge != null && keptAge > STALE_DIM_MS;
  const stale = snapStale || windowsStale || rowStale;
  const keptLine = !keptDead && keptAge != null
    ? ` · as of ${agoLabel(keptAge)} ago · last read failed: ${e.probeError}`
    : "";
  const staleLine = snapStale ? ` · as of ${agoLabel(now - snap)} ago` : keptLine;
  const chip: BalanceChip = {
    key: e.provider, label: brand.label, mono: brand.mono, icon: brand.icon, hue: brand.hue, fg: brand.fg,
    value, barPct, tone, stale, tooltip: `${full} · ${detail}${via}${staleLine}`,
  };
  if (segments) chip.segments = segments;
  return chip;
}
