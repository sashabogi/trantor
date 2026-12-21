// Fleet balance chip drills (#5555, v7 revision): every row kind → the one chip, all branches of
// the pure helper. Pure inputs, pure assertions — no window. Reset short-forms are asserted
// against Date.now()-relative timestamps so they cannot decay.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chipFrom, isKeptReading, isKeptReadingDead, isStale, isWindowStale, isZombie, epochMs, promptCacheLine, resetLine, rowAgeMs, sortRows, toneClass, untilLong, windowAgeLabel, windowAgeMs, type BalanceRow } from "./balanceChips";

// Rows are built from Date.now() and formatted a moment later: on a slow CI runner "2h" became
// "1h 59m" and failed the v0.18.136 release. One frozen clock for the file.
beforeAll(() => { vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-11-27T12:00:00Z") }); });
afterAll(() => { vi.useRealTimers(); });

const row = (r: Partial<BalanceRow>): BalanceRow => ({
  provider: "openrouter", label: "OpenRouter", kind: "prepaid", ok: true, low: false,
  remaining: null, currency: "USD", remainingPct: null, ...r,
});

describe("prepaid rows", () => {
  it("turns remaining into the one number — $ with one decimal", () => {
    const c = chipFrom(row({ remaining: 9.7 }));
    expect(c).not.toBeNull();
    expect(c!.value).toBe("$9.7");
    expect(c!.mono).toBe("OR");
    expect(c!.tone).toBe("ok");
  });

  it("uses the row's own currency symbol", () => {
    expect(chipFrom(row({ remaining: 40, currency: "CNY" }))!.value).toBe("¥40.0");
    expect(chipFrom(row({ remaining: 8, currency: "EUR" }))!.value).toBe("€8.0");
  });

  it("reads the low flag from the report — the hub owns thresholds, not us", () => {
    expect(chipFrom(row({ remaining: 2, low: true }))!.tone).toBe("warn");
    expect(chipFrom(row({ remaining: 2, low: false }))!.tone).toBe("ok");
  });

  it("says unlimited instead of a number when the key has no limit", () => {
    expect(chipFrom(row({ unlimited: true, remaining: null }))!.value).toBe("∞");
  });

  it("shows a question mark when a prepaid balance is unknown", () => {
    expect(chipFrom(row({ remaining: null }))!.value).toBe("?");
  });

  it("names usage and limit in the tooltip when the row carries them", () => {
    const c = chipFrom(row({ remaining: 9.7, usage: 2.25, limit: 12 }))!;
    expect(c.tooltip).toContain("$9.7 left");
    expect(c.tooltip).toContain("$2.3 used");
    expect(c.tooltip).toContain("$12.0 limit");
  });

  it("names the key source in the tooltip", () => {
    expect(chipFrom(row({ remaining: 5, via: "OPENROUTER_API_KEY" }))!.tooltip)
      .toBe("OpenRouter · $5.0 left · via OPENROUTER_API_KEY");
  });

  it("surfaces a fetch error instead of a number, tinted fail", () => {
    const c = chipFrom(row({ ok: false, error: "HTTP 401" }))!;
    expect(c.value).toBe("?");
    expect(c.tone).toBe("fail");
    expect(c.tooltip).toContain("error: HTTP 401");
  });
});

describe("quota rows", () => {
  it("reads as USED counting up, Orca-style, with the time-left beside it (#5570)", () => {
    // 75m30s, not a round hour: untilLong floors to minutes, so a fixture sitting exactly on the
    // hour rendered "1h" only when fixture and render landed in the same millisecond — "59m"
    // under CI load (red on the runner, run 33992833649). Mid-bucket keeps ±30s of drift green.
    const c = chipFrom(row({ kind: "quota", remainingPct: 89, resetTime: Date.now() + 75 * 60000 + 30000 }))!;
    expect(c.value).toBe("11% used 1h 15m");
    expect(c.barPct).toBe(11);
    expect(c.tooltip).toContain("89% left");
    expect(c.tooltip).toContain("resets in 1h");
  });

  // #17509 — a quota row with a number but no reset names that plainly; the old chip said nothing.
  it("says the reset is unknown when a quota row names no reset", () => {
    const c = chipFrom(row({ kind: "quota", remainingPct: 89 }))!;
    expect(c.tooltip).toContain("89% left · reset unknown");
    expect(c.tooltip).not.toContain("resets in");
  });

  // #17509 — the Mac footer read "98% used · resets in soon" for three days off one kept reading
  // whose window had reset two days earlier. A reset behind us is never "soon".
  it("short-forms resets the same way the CLI does — days past 48h; a reset already past says so, never 'soon'", () => {
    expect(chipFrom(row({ kind: "quota", remainingPct: 60, resetTime: Date.now() + 5 * 24 * 3600e3 }))!.tooltip).toContain("resets in 5d");
    expect(chipFrom(row({ kind: "quota", remainingPct: 60, resetTime: Date.now() + 25 * 60000 }))!.tooltip).toContain("resets in 25m");
    const past = chipFrom(row({ kind: "quota", remainingPct: 2, resetTime: Date.now() - 2 * 86400e3 }))!;
    expect(past.tooltip).toContain("reset time passed");
    expect(past.tooltip).not.toContain("soon");
    expect(past.value).toBe("98% used");
    expect(past.value).not.toMatch(/\d+[hd]$/);
    expect(resetLine(Date.now() - 1000)).toBe("reset time passed");
    expect(resetLine(null)).toBe("reset unknown");
    expect(resetLine("not-a-time")).toBe("reset unknown");
  });

  it("ignores a garbage reset time", () => {
    const c = chipFrom(row({ kind: "quota", remainingPct: 60, resetTime: "not-a-time" }))!;
    expect(c.tooltip).not.toContain("resets in");
    expect(c.tooltip).not.toContain("soon");
  });

  // #17509 — the adapter's skip cause names the state in the bar; a dead Kimi login is not a "?".
  it("reads an expired Kimi login as 'token expired' in fail tone with the adapter's line in the tooltip", () => {
    const c = chipFrom(row({ provider: "kimi", label: "Kimi Code", kind: "quota", ok: false, reason: "token_expired",
      error: "Kimi Code login token expired; open Kimi Code to refresh" }))!;
    expect(c.value).toBe("token expired");
    expect(c.tone).toBe("fail");
    expect(c.tooltip).toBe("Kimi Code · error: Kimi Code login token expired; open Kimi Code to refresh");
    const other = chipFrom(row({ kind: "quota", ok: false, error: "HTTP 503" }))!;
    expect(other.value).toBe("?");
  });

  it("shows a question mark when the quota is unknown", () => {
    const c = chipFrom(row({ kind: "quota" }))!;
    expect(c.value).toBe("?");
    expect(c.tooltip).toContain("quota unknown");
  });

  it("marks a numberless Kimi quota as usage unread in warn tone", () => {
    const c = chipFrom(row({ provider: "kimi", label: "Kimi Code", kind: "quota" }))!;
    expect(c.label).toBe("Kimi");
    expect(c.value).toBe("usage unread");
    expect(c.tone).toBe("warn");
    expect(c.barPct).toBeNull();
    expect(c.tooltip).toBe("Kimi Code · usage unread");
  });

  // #14055 — "usage unread" is an evidence line: the adapter's reason rides in the tooltip.
  it("carries the adapter's reason in the tooltip when Kimi usage is unread", () => {
    const noWindow = chipFrom(row({ provider: "kimi", label: "Kimi Code", kind: "quota", detail: "usage unread: no remaining figure in the usage window" }))!;
    expect(noWindow.value).toBe("usage unread");
    expect(noWindow.tone).toBe("warn");
    expect(noWindow.tooltip).toContain("no remaining figure in the usage window");
    const expired = chipFrom(row({ provider: "kimi", label: "Kimi Code", kind: "quota", detail: "Kimi Code login token expired; open Kimi Code to refresh" }))!;
    expect(expired.value).toBe("usage unread");
    expect(expired.tooltip).toContain("login token expired");
  });

  // #7413 — qwen reads only the wall: an active plan has no number, and that is not "unknown".
  it("reads an active plan with a console-only gauge as active, never a question mark", () => {
    const c = chipFrom(row({ provider: "qwen", label: "Qwen", kind: "quota", plan: "token plan", detail: "plan active (remaining % is console-only)" }))!;
    expect(c.value).toBe("active");
    expect(c.tooltip).toContain("plan active · remaining % is console-only");
    expect(c.tooltip).not.toContain("quota unknown");
    expect(c.tone).toBe("ok");
    expect(c.barPct).toBeNull();
  });

  it("keeps the question mark when the detail does not say the plan is active", () => {
    const c = chipFrom(row({ kind: "quota", detail: "gauge unreachable" }))!;
    expect(c.value).toBe("?");
    expect(c.tooltip).toContain("gauge unreachable");
  });

  it("still reads the exhausted wall as 100% used with the reset, detail or not", () => {
    const c = chipFrom(row({ provider: "qwen", label: "Qwen", kind: "quota", remainingPct: 0, plan: "token plan", detail: "7-day token plan exhausted", resetTime: Date.now() + 3 * 24 * 3600e3 }))!;
    expect(c.value).toBe("100% used 3d");
    expect(c.barPct).toBe(100);
    expect(c.tooltip).toContain("0% left");
    expect(c.tooltip).toContain("resets in 3d");
  });
});

describe("windows rows (Claude)", () => {
  const win = (name: string, usedPct: number, resetsAt?: number) => ({ name, usedPct, resetsAt: resetsAt ?? null, locked: null });

  it("reads each window as 'N% used <time-left>' — the Orca standard (#5570)", () => {
    const c = chipFrom(row({
      provider: "claude", label: "Claude", kind: "windows",
      windows: [win("5h", 10, Date.now() + 2 * 3600e3), win("7d", 24, Date.now() + 5 * 24 * 3600e3)],
    }))!;
    expect(c.value).toBe("10% used 2h · 24% used 5d");
    expect(c.barPct).toBe(24); // #13919: the bar binds on the tightest window, not the first
    expect(c.icon).toBe("claude");
    expect(c.tooltip).toContain("5-hour window 10% used, resets in 2h");
    expect(c.tooltip).toContain("weekly 24% used, resets in 5d");
    expect(c.tone).toBe("ok");
  });

  it("a model-SCOPED window shows its name instead of a countdown — '37% used Fable'", () => {
    const c = chipFrom(row({
      provider: "claude", label: "Claude", kind: "windows",
      windows: [win("5h", 8, Date.now() + 5 * 3600e3), win("7d", 30, Date.now() + 3 * 24 * 3600e3),
                { name: "Fable", usedPct: 37, resetsAt: Date.now() + 3 * 24 * 3600e3, locked: null, scoped: true }],
    }))!;
    expect(c.value).toContain("37% used Fable");
    expect(c.value).not.toContain("Fable ·");
  });

  it("codex windows ride the same shape with the openai mark", () => {
    const c = chipFrom(row({
      provider: "codex", label: "Codex", kind: "windows",
      windows: [win("5h", 61, Date.now() + 12 * 60e3), win("7d", 25, Date.now() + 5 * 24 * 3600e3 + 20 * 3600e3)],
    }))!;
    expect(c.value).toBe("61% used 12m · 25% used 5d 20h");
    expect(c.icon).toBe("codex");
  });

  it("tints tr-warn when a window is LOW — remaining under 15%", () => {
    const c = chipFrom(row({
      provider: "claude", kind: "windows",
      windows: [win("5h", 92, Date.now() + 3600e3), win("7d", 24)],
    }))!;
    expect(c.tone).toBe("warn");
  });

  it("tints tr-fail and names the lock when a window is locked", () => {
    const c = chipFrom(row({
      provider: "claude", kind: "windows",
      windows: [{ name: "5h", usedPct: 10, resetsAt: null, locked: "concurrent" }, win("7d", 24)],
    }))!;
    expect(c.tone).toBe("fail");
    expect(c.tooltip).toContain("LOCKED");
  });

  it("shows a question mark when no window has a number", () => {
    expect(chipFrom(row({ provider: "claude", kind: "windows", windows: [{ name: "5h", usedPct: null, resetsAt: null, locked: null }] }))!.value).toBe("?");
  });
});

describe("subscription / plan-only rows", () => {
  it("renders icon + 'plan' — small, honest, never a fake number", () => {
    expect(chipFrom(row({ provider: "kimi", kind: "subscription", plan: "Kimi Code" }))!.value).toBe("plan");
    expect(chipFrom(row({ provider: "codex", label: "codex", kind: "subscription" }))!.value).toBe("plan");
  });

  it("keeps the plan name in the tooltip", () => {
    expect(chipFrom(row({ kind: "subscription", plan: "pro" }))!.tooltip).toBe("OpenRouter · subscription · pro");
  });
});

describe("brand monograms", () => {
  it("maps the known crew providers to their hue + monogram", () => {
    const claude = chipFrom(row({ provider: "claude", label: "Claude", kind: "windows" }))!;
    expect(claude.mono).toBe("Cl");
    expect(claude.hue).toBe("#D97757");
    expect(chipFrom(row({ provider: "deepseek" }))!.mono).toBe("DS");
    expect(chipFrom(row({ provider: "zai" }))!.mono).toBe("GL");
    expect(chipFrom(row({ provider: "glm" }))!.mono).toBe("GL");
    expect(chipFrom(row({ provider: "codex", kind: "subscription" }))!.mono).toBe("Cx");
    expect(chipFrom(row({ provider: "openrouter" }))!.mono).toBe("OR");
  });

  it("falls back to the label's first letters for an unknown provider", () => {
    expect(chipFrom(row({ provider: "mystery-provider", label: "Mystery AI" }))!.mono).toBe("MY");
  });
});

describe("staleness and zombies", () => {
  it("isStale dims once the snapshot is older than 30 min", () => {
    expect(isStale(Date.now())).toBe(false);
    expect(isStale(Date.now() - 31 * 60 * 1000)).toBe(true);
    expect(isStale(0)).toBe(false);
  });

  it("a stale snapshot earns an 'as of' line in the tooltip", () => {
    const c = chipFrom(row({ remaining: 5 }), { snapshotTs: Date.now() - 2 * 3600e3 })!;
    expect(c.stale).toBe(true);
    expect(c.tooltip).toContain("as of 2h ago");
  });

  it("a fresh snapshot stays unstale with no as-of line", () => {
    const c = chipFrom(row({ remaining: 5 }), { snapshotTs: Date.now() })!;
    expect(c.stale).toBe(false);
    expect(c.tooltip).not.toContain("as of");
  });

  it("a gemini zombie row hides once the snapshot is older than 24h", () => {
    const z = row({ provider: "gemini", label: "Gemini", kind: "subscription", plan: "deprecated" });
    expect(chipFrom(z, { snapshotTs: Date.now() - 25 * 3600e3 })).toBeNull();
    expect(isZombie(z, Date.now() - 25 * 3600e3)).toBe(true);
  });

  it("a gemini row hides even on a FRESH snapshot — the CLI is retired, a row is always a ghost", () => {
    const z = row({ provider: "gemini", label: "Gemini", kind: "subscription", plan: "deprecated" });
    expect(isZombie(z, Date.now())).toBe(true);
    expect(chipFrom(z, { snapshotTs: Date.now() })).toBeNull();
    expect(isZombie(row({ provider: "codex", kind: "subscription", plan: "plus" }), Date.now() - 25 * 3600e3)).toBe(false);
  });
});

// #17509 — the collector re-serves its last good row under a FRESH snapshot ts when a probe fails.
// The Mac's Kimi login died on 12-18 and the footer kept "98% used · resets soon" for three days,
// because the chip only looked at the snapshot's age. The row's own observation dates it.
describe("kept last-good readings (#17509)", () => {
  // Read Date.now() at call time: the file's frozen clock is installed in beforeAll, after this
  // describe body has been collected.
  const macRow = (over: Partial<BalanceRow> = {}): BalanceRow => row({
    provider: "kimi", label: "Kimi Code", kind: "quota", remainingPct: 2, low: true,
    resetTime: Date.now() - 2 * 86400e3, stale: true, observedAt: Date.now() - 3 * 86400e3, ageMs: 3 * 86400e3,
    probeError: "Kimi Code token refresh rejected (HTTP 400 invalid_grant); log in to Kimi Code again",
    ...over,
  });

  it("a kept reading outlived by its window is the probe failure, never a stale percent", () => {
    const c = chipFrom(macRow(), { snapshotTs: Date.now() })!;
    expect(c.value).toBe("?");
    expect(c.tone).toBe("fail");
    expect(c.barPct).toBeNull();
    expect(c.stale).toBe(true);
    expect(c.tooltip).toContain("error: Kimi Code token refresh rejected (HTTP 400 invalid_grant)");
    expect(c.tooltip).toContain("last good reading 3d ago");
    expect(c.tooltip).not.toContain("98%");
    expect(c.tooltip).not.toContain("soon");
  });

  it("an undatable kept reading is dead too", () => {
    const now = Date.now();
    const undatable = macRow({ observedAt: null, ageMs: null });
    expect(isKeptReadingDead(undatable, now)).toBe(true);
    expect(rowAgeMs(undatable, now)).toBeNull();
    expect(chipFrom(undatable, { snapshotTs: now })!.value).toBe("?");
  });

  it("a quota reading dies with its reset even when the observation is recent", () => {
    const now = Date.now();
    const recent = macRow({ observedAt: now - 5 * 60000, ageMs: 5 * 60000, resetTime: now - 60000 });
    const c = chipFrom(recent, { snapshotTs: now })!;
    expect(c.value).toBe("?");
    expect(c.tone).toBe("fail");
    expect(c.tooltip).toContain("error: Kimi Code token refresh rejected");
    expect(c.tooltip).toContain("last good reading 5m ago");
  });

  it("inside the horizon the number stays, dated, with the reason the live read failed", () => {
    const now = Date.now();
    const c = chipFrom(macRow({ remainingPct: 96, low: false, resetTime: now + 5 * 86400e3, observedAt: now - 5 * 60000, ageMs: 5 * 60000 }), { snapshotTs: now })!;
    expect(c.value).toBe("4% used 5d");
    expect(c.stale).toBe(false);
    expect(c.tooltip).toContain("96% left · resets in 5d");
    expect(c.tooltip).toContain("as of 5m ago · last read failed: Kimi Code token refresh rejected");
  });

  // The horizon is the whole grace: past it the row is the probe failure even while its window is
  // still open — a dimmed number would be the "fresh-looking 2%" again, only greyer.
  it("past the horizon a kept reading is the failure even while its window is still open", () => {
    const now = Date.now();
    const late = macRow({ remainingPct: 96, low: false, resetTime: now + 5 * 86400e3, observedAt: now - 45 * 60000, ageMs: 45 * 60000,
      reason: "token_expired", probeError: "Kimi Code login token expired; open Kimi Code to refresh" });
    const c = chipFrom(late, { snapshotTs: now })!;
    expect(c.value).toBe("token expired");
    expect(c.tone).toBe("fail");
    expect(c.stale).toBe(true);
    expect(c.tooltip).toContain("last good reading 45m ago");
    expect(c.tooltip).not.toContain("4% used");
  });

  it("the kept marker on a dead login names the state in the bar", () => {
    const c = chipFrom(macRow({ reason: "token_expired", probeError: "Kimi Code login token expired; open Kimi Code to refresh" }), { snapshotTs: Date.now() })!;
    expect(c.value).toBe("token expired");
    expect(c.tooltip).toContain("error: Kimi Code login token expired; open Kimi Code to refresh");
  });

  it("a row without the marker is untouched by any of this", () => {
    const now = Date.now();
    expect(isKeptReading(row({ kind: "quota", remainingPct: 50 }))).toBe(false);
    expect(isKeptReadingDead(row({ kind: "quota", remainingPct: 50, observedAt: now - 10 * 86400e3 }), now)).toBe(false);
    expect(chipFrom(row({ kind: "quota", remainingPct: 50, resetTime: now + 86400e3 }), { snapshotTs: now })!.tooltip).not.toContain("as of");
  });
});

describe("brightness classes", () => {
  it("ok reads at full text brightness, warn and fail carry the status tint", () => {
    expect(toneClass("ok")).toBe("text-[var(--color-tr-text)]");
    expect(toneClass("warn")).toBe("text-[var(--color-tr-warn)]");
    expect(toneClass("fail")).toBe("text-[var(--color-tr-fail)]");
  });
});

describe("chip order", () => {
  it("sorts Claude (windows) first, then prepaid $, then quota, then plan", () => {
    const sub = row({ provider: "kimi", kind: "subscription", plan: "Kimi Code" });
    const quota = row({ provider: "zai", kind: "quota", remainingPct: 50 });
    const prepaid = row({ provider: "openrouter", remaining: 5 });
    const claude = row({ provider: "claude", kind: "windows", windows: [] });
    const sorted = sortRows([sub, quota, prepaid, claude]).map(e => e.provider);
    expect(sorted).toEqual(["claude", "openrouter", "zai", "kimi"]);
  });
});

describe("prompt cache line (#12094)", () => {
  const claude = (promptCache: BalanceRow["promptCache"]) => row({
    provider: "claude", label: "Claude", kind: "windows", windows: [{ name: "5h", usedPct: 30 }], promptCache,
  });
  it("adds a one-line prompt cache read to the Claude chip tooltip", () => {
    const c = chipFrom(claude({ warm: true, hitRatio: 0.94 }))!;
    expect(c.tooltip).toContain("prompt cache 94% hit (warm)");
  });
  it("says cold with the last miss cause when the cache went cold", () => {
    expect(promptCacheLine({ warm: false, hitRatio: 0.5, lastMissCause: "tools_changed" }))
      .toBe("prompt cache 50% hit (cold, last miss: tools changed)");
  });
  it("adds nothing without a ratio", () => {
    expect(promptCacheLine({ warm: true, hitRatio: null })).toBe("");
    expect(promptCacheLine(null)).toBe("");
    expect(chipFrom(claude(undefined))!.tooltip).not.toContain("prompt cache");
  });
});

describe("untilLong — the Orca countdown", () => {
  const now = Date.now();
  it("two units, largest first", () => {
    expect(untilLong(now + (5 * 24 + 4) * 3600e3 + 30e3, now)).toBe("5d 4h");
    expect(untilLong(now + 105 * 60e3, now)).toBe("1h 45m");
    expect(untilLong(now + 12 * 60e3, now)).toBe("12m");
    expect(untilLong(now + 24 * 3600e3, now)).toBe("1d");
  });
  it("past or garbage is honest", () => {
    expect(untilLong(now - 1000, now)).toBe(null); // #13919: a past reset is no countdown, never "now"
    expect(untilLong("not-a-time", now)).toBe(null);
    expect(untilLong(null, now)).toBe(null);
  });
});

// #13919 drill on 2.1.61: the bar read "13% used now" while the CLI said 7d 13%, resets 4d. The
// statusline cache carries resets_at in epoch SECONDS; these rows are shaped like the real ones.
describe("Claude windows from real-shaped rows (#13919)", () => {
  let now = 0;
  beforeEach(() => { now = Date.now(); }); // read the frozen clock, not the collection-time one
  const claude = (windows: NonNullable<BalanceRow["windows"]>): BalanceRow =>
    row({ provider: "claude", label: "Claude", kind: "windows", windows });

  it("reads an epoch-seconds reset as the real future reset", () => {
    const sevenDaySecs = Math.floor((now + (4 * 24 + 12) * 3600e3) / 1000);
    const c = chipFrom(claude([{ name: "7d", usedPct: 13, resetsAt: sevenDaySecs, locked: null }]))!;
    expect(c.value).toBe("13% used 4d 12h");
    expect(c.tooltip).toContain("weekly 13% used, resets in 5d");
    expect(epochMs(sevenDaySecs)).toBe(sevenDaySecs * 1000);
    expect(epochMs(String(sevenDaySecs))).toBe(sevenDaySecs * 1000);
  });

  it("drops a past 5-hour window and binds on the future 7-day one", () => {
    const c = chipFrom(claude([
      { name: "5h", usedPct: 40, resetsAt: Math.floor((now - 2 * 3600e3) / 1000), locked: null },
      { name: "7d", usedPct: 13, resetsAt: "2026-12-01T23:59:59.669665+00:00", locked: null },
      { name: "Fable", usedPct: 2, resetsAt: "2026-12-01T23:59:59.669848+00:00", locked: null, scoped: true },
    ]))!;
    expect(c.value).toBe("13% used 4d 11h · 2% used Fable");
    expect(c.value).not.toMatch(/now/);
    expect(c.barPct).toBe(13);
    expect(c.tooltip).toContain("5-hour window: no active window");
  });

  it("says no active window when every window has reset", () => {
    const c = chipFrom(claude([{ name: "5h", usedPct: 13, resetsAt: now - 60e3, locked: null }]))!;
    expect(c.value).toBe("no active window");
    expect(c.barPct).toBeNull();
  });

  it("binds the bar on the highest live window, not the first", () => {
    const c = chipFrom(claude([
      { name: "5h", usedPct: 8, resetsAt: now + 3600e3, locked: null },
      { name: "7d", usedPct: 61, resetsAt: now + 3 * 86400e3, locked: null },
    ]))!;
    expect(c.barPct).toBe(61);
  });

  it("shows per-window age and marks only windows older than 30 minutes stale (#15114)", () => {
    const c = chipFrom(claude([
      { name: "7d", usedPct: 49, resetsAt: now + 5 * 86400e3, locked: null, observedAt: now - 3 * 60_000 },
      { name: "Fable", usedPct: 40, resetsAt: now + 5 * 86400e3, locked: null, scoped: true, observedAt: now - 45 * 60_000 },
    ]), { now, snapshotTs: now })!;
    expect(c.value).toBe("49% used 5d · 3m ago · 40% used Fable · 45m ago");
    expect(c.segments).toEqual([
      { name: "7d", text: "49% used 5d · 3m ago", age: "3m ago", stale: false },
      { name: "Fable", text: "40% used Fable · 45m ago", age: "45m ago", stale: true },
    ]);
    expect(c.stale).toBe(false);
    expect(c.tooltip).toContain("weekly 49% used, resets in 5d, 3m ago");
    expect(c.tooltip).toContain("Fable window 40% used, resets in 5d, 45m ago, stale");
  });

  it("marks the chip stale when every active window is older than 30 minutes even on a fresh snapshot", () => {
    const c = chipFrom(claude([
      { name: "7d", usedPct: 49, resetsAt: now + 5 * 86400e3, observedAt: now - 31 * 60_000 },
      { name: "Fable", usedPct: 40, scoped: true, ageMs: 40 * 60_000 },
    ]), { now, snapshotTs: now })!;
    expect(c.stale).toBe(true);
    expect(c.segments?.every(s => s.stale)).toBe(true);
    expect(c.tooltip).not.toContain("as of 0m ago");
  });

  it("uses 30 minutes as the per-window stale threshold and formats sub-minute ages in seconds", () => {
    expect(windowAgeMs({ observedAt: now - 12_000 }, now)).toBe(12_000);
    expect(windowAgeLabel(12_000)).toBe("12s ago");
    expect(windowAgeLabel(3 * 60_000)).toBe("3m ago");
    expect(isWindowStale({ observedAt: now - 30 * 60_000 }, now)).toBe(false);
    expect(isWindowStale({ observedAt: now - (30 * 60_000 + 1) }, now)).toBe(true);
    expect(isWindowStale({ ageMs: 31 * 60_000 }, now)).toBe(true);
    expect(isWindowStale({}, now)).toBe(false);
  });
});
