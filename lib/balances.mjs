// trantor provider credit — "how much is left" per provider, keys from the environment.
// Two kinds of left: prepaid (a balance) and quota (a window that resets).

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

import { readProviderIdentity } from "./dispatcher/accounts.mjs";
import { kimiSignedOutMessage, readKimiAuth } from "./kimi-auth.mjs";

const TIMEOUT = 8000;
export const USAGE_WINDOW_STALE_MS = 30 * 60 * 1000;
const CLAUDE_USAGE_POLL_MS = 5 * 60 * 1000;
const CLAUDE_USAGE_JITTER_MS = 60 * 1000;
const KIMI_CLIENT_ID = "17e5f671-d194-4dfb-9706-5516cb48c098";
const KIMI_REGIONS = {
  "mainland-cn": { oauthHost: "https://auth.kimi.com", baseUrl: "https://api.kimi.com/coding/v1" },
  global: { oauthHost: "https://auth.kimi.ai", baseUrl: "https://api.kimi.ai/coding/v1" },
};

function kimiTokenRegion(token) {
  const payload = String(token || "").split(".")[1];
  if (!payload) return null;
  try {
    const issuer = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).iss;
    const host = new URL(issuer).hostname;
    if (host === "auth.kimi.ai") return "global";
    if (host === "auth.kimi.com") return "mainland-cn";
  } catch {}
  return null;
}

export function kimiOAuthRegion(credentials, env = {}, home = homedir()) {
  const fromToken = kimiTokenRegion(credentials?.access_token);
  if (fromToken) return fromToken;
  for (const value of [env.KIMI_CODE_OAUTH_HOST, env.KIMI_OAUTH_HOST, env.KIMI_CODE_BASE_URL]) {
    try {
      const host = new URL(value).hostname;
      if (host === "auth.kimi.ai" || host === "api.kimi.ai") return "global";
      if (host === "auth.kimi.com" || host === "api.kimi.com") return "mainland-cn";
    } catch {}
  }
  try {
    const marker = readFileSync(join(home, ".kimi-code", "region"), "utf8").trim();
    if (marker === "global" || marker === "mainland-cn") return marker;
  } catch {}
  return "mainland-cn";
}

function writeKimiCredentials(credentialPath, credentials) {
  const mode = statSync(credentialPath).mode & 0o7777;
  const temporary = join(dirname(credentialPath), `.${basename(credentialPath)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify(credentials, null, 2)}\n`, { mode });
    chmodSync(temporary, mode);
    renameSync(temporary, credentialPath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw new Error(`Kimi Code token refreshed but credentials could not be saved: ${error.message}`);
  }
}

async function refreshKimiCredentials(credentials, credentialPath, env, home) {
  const region = kimiOAuthRegion(credentials, env, home);
  const oauthHost = String(env.KIMI_CODE_OAUTH_HOST || env.KIMI_OAUTH_HOST || KIMI_REGIONS[region].oauthHost).replace(/\/+$/, "");
  let response;
  try {
    response = await fetch(`${oauthHost}/api/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        client_id: KIMI_CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: credentials.refresh_token,
      }),
      signal: AbortSignal.timeout(TIMEOUT),
    });
  } catch (error) {
    throw new Error(`Kimi Code token refresh failed: ${error.message}`);
  }
  const text = await response.text();
  let body; try { body = JSON.parse(text); } catch { body = null; }
  if (!response.ok) {
    const code = body?.error;
    const rejected = response.status === 400 || response.status === 401 || response.status === 403 || code === "invalid_grant";
    const reason = `HTTP ${response.status}${code ? ` ${code}` : ""}`;
    if (rejected) throw new Error(`Kimi Code token refresh rejected (${reason}); log in to Kimi Code again`);
    throw new Error(`Kimi Code token refresh failed (${reason})`);
  }
  const expiresIn = Number(body?.expires_in);
  if (!body?.access_token || !body?.refresh_token || !Number.isFinite(expiresIn) || expiresIn <= 0) {
    throw new Error("Kimi Code token refresh failed: malformed token response");
  }
  const refreshed = {
    ...credentials,
    access_token: body.access_token,
    refresh_token: body.refresh_token,
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
    scope: body.scope || "",
    token_type: body.token_type || "Bearer",
    expires_in: expiresIn,
  };
  writeKimiCredentials(credentialPath, refreshed);
  return refreshed;
}

async function getJSON(url, key, extraHeaders = {}) {
  const r = await fetch(url, {
    headers: { Authorization: `Bearer ${key}`, "content-type": "application/json", Accept: "application/json", ...extraHeaders },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  const text = await r.text();
  let body; try { body = JSON.parse(text); } catch { body = null; }
  if (!r.ok) throw new Error(`HTTP ${r.status}${body?.error?.message ? " — " + body.error.message : ""}`);
  return body ?? {};
}

const num = (v) => (v == null || v === "" || isNaN(Number(v))) ? null : Number(v);

export function refreshUsageWindowAge(window, now = Date.now()) {
  const observedAt = window?.observedAt != null && Number.isFinite(Number(window.observedAt)) ? Number(window.observedAt) : null;
  const ageMs = observedAt == null ? null : Math.max(0, now - observedAt);
  return { ...window, observedAt, ageMs, stale: observedAt == null ? window?.stale === true : ageMs > USAGE_WINDOW_STALE_MS };
}

export function refreshUsageWindowAges(row, now = Date.now()) {
  if (!Array.isArray(row?.windows)) return { ...row };
  return { ...row, windows: row.windows.map(window => refreshUsageWindowAge(window, now)) };
}

function readClaudeUsageCache(path) {
  try {
    const cache = JSON.parse(readFileSync(path, "utf8"));
    return cache && !Array.isArray(cache) ? cache : {};
  } catch { return {}; }
}

function writeClaudeUsageCache(path, cache) {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, `${JSON.stringify(cache, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    try { rmSync(temporary, { force: true }); } catch {}
  }
}

function retryAfterAt(value, now) {
  if (value == null || value === "") return now;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return now + Math.max(0, seconds) * 1000;
  const date = Date.parse(String(value));
  return Number.isFinite(date) ? date : now;
}

// Adapter shape: { provider, label, kind, match:[profile names], envKeys, async fetch(key) }. Balances
// are queried only for providers in the user's profile, never for every key in the ambient env.
export const ADAPTERS = [
  {
    // The Claude subscription's REAL windows — the same numbers the claude.ai usage page shows.
    // Auth is the operator's own Claude Code OAuth token (credentials file, then the macOS
    // keychain entry Claude Code itself writes). Read-only, machine-local; only the resulting
    // percentages ever leave this process (the hub snapshot) — the token never does.
    provider: "claude", label: "Claude", kind: "windows", match: ["claude", "anthropic"], envKeys: [],
    keyless: true,
    async fetch(key, env, options = {}) {
      const now = options.now || Date.now;
      const random = options.random || Math.random;
      const home = options.home ?? homedir();
      const cachePath = options.claudeUsageCachePath || join(home, ".agent-bus", "usage-claude-oauth.json");
      const cache = readClaudeUsageCache(cachePath);
      const live = (() => {
        try {
          const l = JSON.parse(readFileSync(join(home, ".agent-bus", "usage-claude-live.json"), "utf8"));
          return l && l.ts != null && Number.isFinite(Number(l.ts)) ? l : null;
        } catch { return null; }
      })();
      const liveWin = (w, name) => (w && (w.used_percentage ?? w.utilization) != null)
        // The statusline reports resets_at in epoch SECONDS; the snapshot carries ms like every other row (#13919).
        ? refreshUsageWindowAge({ name, usedPct: Math.round(Number(w.used_percentage ?? w.utilization)), resetsAt: resetMs(w.resets_at), locked: null, observedAt: Number(live.ts) }, now())
        : null;
      const liveWindows = () => live ? [liveWin(live.fiveHour, "5h"), liveWin(live.sevenDay, "7d")].filter(Boolean) : [];
      const oauthWindows = (d, observedAt) => {
        const win = (w, name) => (w && w.utilization != null)
          ? { name, usedPct: Math.round(w.utilization), resetsAt: w.resets_at || null, locked: w.locked_reason || null, observedAt }
          : null;
        // Model-scoped weekly limits ride limits[] as their own segment ("36% used Fable"); the
        // session/weekly_all entries there duplicate five_hour/seven_day, so only scoped ones add information.
        const scoped = (Array.isArray(d?.limits) ? d.limits : [])
          .filter((l) => l && l.kind === "weekly_scoped" && l.percent != null && l.scope?.model?.display_name)
          .map((l) => ({ name: String(l.scope.model.display_name), usedPct: Math.round(l.percent),
                         resetsAt: l.resets_at || null, locked: null, scoped: true, observedAt }));
        return [win(d?.five_hour, "5h"), win(d?.seven_day, "7d"), ...scoped].filter(Boolean);
      };
      const cachedWindows = cache.response && cache.observedAt != null ? oauthWindows(cache.response, Number(cache.observedAt)) : [];
      const merge = oauth => {
        const core = new Map(liveWindows().map(w => [w.name, w]));
        for (const w of oauth.filter(w => !w.scoped)) {
          const current = core.get(w.name);
          if (!current || (w.observedAt ?? 0) >= (current.observedAt ?? 0)) core.set(w.name, w);
        }
        return [...core.values(), ...oauth.filter(w => w.scoped)].map(w => refreshUsageWindowAge(w, now()));
      };
      const fallback = () => {
        const windows = merge(cachedWindows);
        return windows.length ? { windows, live: liveWindows().length > 0 } : null;
      };
      const started = now();
      if (Number.isFinite(Number(cache.nextPollAt)) && started < Number(cache.nextPollAt)) {
        const kept = fallback();
        if (kept) return kept;
        throw new Error(`usage endpoint ${cache.lastStatus || "unavailable"}; polling paused`);
      }
      const tok = await (options.claudeOAuthToken || claudeOAuthToken)(home);
      if (!tok) {
        const kept = fallback();
        if (kept) return kept;
        throw new Error("no Claude Code OAuth token found");
      }
      const nextPollAt = Math.floor(started + CLAUDE_USAGE_POLL_MS + random() * CLAUDE_USAGE_JITTER_MS);
      writeClaudeUsageCache(cachePath, { ...cache, lastAttemptAt: started, nextPollAt });
      let r;
      try {
        r = await (options.claudeFetch || fetch)(options.claudeUsageUrl || "https://api.anthropic.com/api/oauth/usage", {
          headers: { authorization: `Bearer ${tok}`, "anthropic-beta": "oauth-2025-04-20" },
          signal: AbortSignal.timeout(8000),
        });
      } catch (e) {
        const kept = fallback();
        if (kept) return kept;
        throw e;
      }
      if (!r.ok) {
        writeClaudeUsageCache(cachePath, { ...cache, lastAttemptAt: started,
          nextPollAt: Math.max(nextPollAt, retryAfterAt(r.headers.get("retry-after"), started)), lastStatus: r.status });
        const kept = fallback();
        if (kept) return kept;
        throw new Error(`usage endpoint ${r.status}`);
      }
      let d;
      try { d = await r.json(); }
      catch (error) {
        const kept = fallback();
        if (kept) return kept;
        throw error;
      }
      const observedAt = now();
      writeClaudeUsageCache(cachePath, { response: d, observedAt, lastAttemptAt: started, nextPollAt, lastStatus: 200 });
      return { windows: merge(oauthWindows(d, observedAt)) };
    },
  },

  {
    provider: "openrouter", label: "OpenRouter", kind: "prepaid", match: ["openrouter"], envKeys: ["OPENROUTER_API_KEY"],
    async fetch(key) {
      const d = (await getJSON("https://openrouter.ai/api/v1/key", key)).data || {};
      // #9805: /key limit_remaining is this KEY's spending cap, not the account; the balance is /credits.
      const unlimited = d.limit_remaining == null && d.limit == null;
      const keyRemaining = num(d.limit_remaining) != null ? num(d.limit_remaining)
        : (num(d.limit) != null ? Math.max(0, num(d.limit) - (num(d.usage) || 0)) : null);
      let account = null;
      try {
        const c = (await getJSON("https://openrouter.ai/api/v1/credits", key)).data || {};
        if (num(c.total_credits) != null) account = num(c.total_credits) - (num(c.total_usage) || 0);
      } catch { /* /credits unreachable: fall back to the key cap, labelled as such */ }
      const remaining = account != null ? account : keyRemaining;
      return { remaining, currency: "USD", usage: num(d.usage), limit: num(d.limit), unlimited,
               source: account != null ? "account" : "key-cap", keyRemaining };
    },
  },
  {
    provider: "deepseek", label: "DeepSeek", kind: "prepaid", match: ["deepseek"], envKeys: ["DEEPSEEK_API_KEY"],
    async fetch(key) {
      const j = await getJSON("https://api.deepseek.com/user/balance", key);   // global endpoint (no CN/intl split)
      const info = (j.balance_infos || [])[0] || {};
      return { remaining: num(info.total_balance), currency: info.currency || "USD", available: !!j.is_available };
    },
  },
  {
    provider: "moonshot", label: "Moonshot", kind: "prepaid", match: ["moonshot"], envKeys: ["MOONSHOT_API_KEY"],
    async fetch(key) {
      // international platform; china is api.moonshot.cn. (Distinct from Kimi Code sk-kim keys below.)
      const j = await getJSON("https://api.moonshot.ai/v1/users/me/balance", key);
      const d = j.data || j;
      return { remaining: num(d.available_balance), currency: "CNY", cash: num(d.cash_balance), voucher: num(d.voucher_balance) };
    },
  },
  {
    provider: "kimi", label: "Kimi Code", kind: "quota", match: ["kimi"], envKeys: ["KIMI_API_KEY"], keyless: true,
    async fetch(key, env = {}, options = {}) {
      const home = options.home ?? homedir();
      const auth = readKimiAuth(home);
      let oauthCredentials = null;
      let oauthCredentialPath = null;
      let via = "oauth";
      if (auth.signedIn) {
        oauthCredentials = auth.credentials;
        oauthCredentialPath = auth.path;
      } else if (auth.state === "empty") {
        throw Object.assign(new Error(kimiSignedOutMessage()), { via: "oauth" });
      } else if (!existsSync(join(home, ".kimi-code")) && !existsSync(join(home, ".kimi", ".migrated-to-kimi-code"))) {
        try {
          const legacyPath = join(home, ".kimi", "credentials", "kimi-code.json");
          const legacy = JSON.parse(readFileSync(legacyPath, "utf8"));
          if (String(legacy?.access_token || "").trim() || String(legacy?.refresh_token || "").trim()) {
            oauthCredentials = legacy;
            oauthCredentialPath = legacyPath;
          }
        } catch {}
      }
      let token = oauthCredentials ? String(oauthCredentials.access_token || "").trim() : "";
      if (oauthCredentials) {
        let needsRefresh = !token;
        if (!needsRefresh && oauthCredentials.expires_at != null) {
          const rawExpiry = oauthCredentials.expires_at;
          const numericExpiry = Number(rawExpiry);
          let expiresAt = Number.isFinite(numericExpiry) ? numericExpiry : Date.parse(String(rawExpiry));
          if (expiresAt > 0 && expiresAt < 1e12) expiresAt *= 1000;
          if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= Date.now()) needsRefresh = true;
        }
        if (needsRefresh) {
          if (!String(oauthCredentials.refresh_token || "").trim()) {
            throw Object.assign(new Error("Kimi Code login token expired and no refresh_token exists; log in to Kimi Code again"), { via: "oauth" });
          }
          try {
            oauthCredentials = await refreshKimiCredentials(oauthCredentials, oauthCredentialPath, env, home);
          } catch (error) {
            throw Object.assign(error, { via: "oauth" });
          }
          token = oauthCredentials.access_token;
        }
      } else if (key) {
        token = key;
        via = "KIMI_API_KEY";
      } else {
        throw Object.assign(new Error(kimiSignedOutMessage()), { via: "oauth" });
      }
      const region = kimiOAuthRegion(oauthCredentials || { access_token: token }, env, home);
      const base = String(env.KIMI_CODE_BASE_URL || KIMI_REGIONS[region].baseUrl).replace(/\/+$/, "");
      let j;
      try { j = await getJSON(`${base}/usages`, token); }
      catch (error) { throw Object.assign(error, { via }); }
      const windowMinutes = (entry) => {
        const duration = Number(entry?.window?.duration);
        const unit = String(entry?.window?.timeUnit || "minutes").toLowerCase();
        const factor = unit.startsWith("second") ? 1 / 60 : unit.startsWith("hour") ? 60 : unit.startsWith("day") ? 1440 : 1;
        return Number.isFinite(duration) ? duration * factor : null;
      };
      const w = [...(j.limits || [])].sort((a, b) => Math.abs((windowMinutes(a) ?? Infinity) - 300) - Math.abs((windowMinutes(b) ?? Infinity) - 300))[0];
      const left = num(w?.detail?.remaining), limit = num(w?.detail?.limit);
      const remainingPct = limit > 0 && left != null ? Math.round(left / limit * 100) : null;
      const hours = windowMinutes(w) / 60;
      // #14055 — a null remainingPct still names WHY: the app chip's "usage unread" tooltip and
      // the CLI line (fmtBalance) carry this detail instead of a bare unread with no reason.
      const unreadWhy = !w ? "no usage window in the limits answer"
        : left == null ? "no remaining figure in the usage window"
        : "no usable limit figure in the usage window";
      const detail = remainingPct == null ? `usage unread: ${unreadWhy}` : `${remainingPct}% left in ${Math.round(hours)}h window`;
      const plan = (j.user?.membership?.level || "").replace("LEVEL_", "").toLowerCase() || "coding";
      const shortReset = w?.detail?.resetTime || j.usage?.resetTime || null;
      // #15489: the weekly wall rides beside the 5h window. While it is spent, the 5h gauge reads
      // 100% left over a seat that cannot run, so the tighter of the two windows is the headline.
      const weekly = kimiWeeklyWindow(j, windowMinutes);
      if (weekly && (remainingPct == null || weekly.remainingPct < remainingPct)) {
        const shortSays = remainingPct == null ? "" : ` (5h window ${remainingPct}% left)`;
        return { remainingPct: weekly.remainingPct, plan, resetTime: weekly.resetTime || shortReset, window: "7-day",
          detail: `${weekly.remainingPct}% left in 7-day window${shortSays}`, via };
      }
      return { remainingPct, plan, resetTime: shortReset, detail, via };
    },
  },
  {
    provider: "zai", label: "Z.ai (GLM)", kind: "quota", match: ["zai", "glm", "zhipu"], envKeys: ["ZAI_API_KEY", "GLM_API_KEY"],
    async fetch(key) {
      // international Z.ai; coding-plan quota lives at undocumented monitor endpoints (used by their own UI).
      const j = await getJSON("https://api.z.ai/api/monitor/usage/quota/limit", key);
      const limits = j.data?.limits || [];
      const tokens = limits.filter(l => l.type === "TOKENS_LIMIT");
      // headline = the most-consumed token window (lowest remaining %)
      const head = [...tokens].sort((a, b) => (b.percentage || 0) - (a.percentage || 0))[0] || tokens[0];
      const remainingPct = head ? Math.max(0, 100 - (num(head.percentage) || 0)) : null;
      let plan = j.data?.level ? `GLM ${String(j.data.level).toUpperCase()}` : "GLM coding";
      try { const sub = await getJSON("https://api.z.ai/api/biz/subscription/list", key); const p = (sub.data || []).find(x => x.status === "VALID") || (sub.data || [])[0]; if (p?.productName) plan = p.productName; } catch {}
      return { remainingPct, plan, resetTime: head?.nextResetTime || null, detail: "" };
    },
  },
  {
    // #6131: the Qwen plan's gauge is cookie-only, so this reads the WALL (a 429 insufficient_quota
    // with the reset time) and says "unknown" otherwise; the empty-messages probe costs no tokens.
    provider: "qwen", label: "Qwen", kind: "quota", match: ["qwen"], envKeys: ["QWEN_API_KEY"],
    async fetch(key, env = {}) {
      const base = String(env.QWEN_BASE_URL || "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1").replace(/\/+$/, "");
      // Ask the plan which models it has rather than hard-coding an id that a rename would break
      // (and this doubles as the auth check: a rejected key 401s here, before the probe).
      const model = ((await getJSON(`${base}/models`, key)).data || [])[0]?.id;
      if (!model) throw new Error("token plan lists no models");
      const r = await fetch(`${base}/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "content-type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ model, messages: [] }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      let body; try { body = JSON.parse(await r.text()); } catch { body = null; }
      const err = body?.error || {};
      if (r.status === 401 || err.code === "invalid_api_key") throw new Error("invalid API key");
      if (r.status === 429 || err.code === "insufficient_quota") {
        // retry-after is authoritative (seconds, exact); the message carries the same instant as
        // "MM-DD HH:MM:SS UTC" with no year, so it is only the fallback.
        const secs = num(r.headers.get("retry-after"));
        const resetTime = secs > 0 ? Date.now() + secs * 1000 : qwenResetFromMessage(err.message);
        return { remainingPct: 0, plan: "token plan", resetTime, detail: "7-day token plan exhausted" };
      }
      // The gate let the request through, so the plan still has room — but how much is console-only.
      return { remainingPct: null, plan: "token plan", resetTime: null, detail: "plan active (remaining % is console-only)" };
    },
  },
];

/// #15489: Kimi's weekly window from a /usages answer, as { remainingPct, resetTime }, or null when
/// the answer carries no weekly figure. Sources in order: a >=7-day entry in limits[], the top-level
/// usage {limit, used} (the live answer's weekly window), then usages.limit_7d.used_ratio.
export function kimiWeeklyWindow(j, windowMinutes) {
  const week = 7 * 1440;
  const entry = (j?.limits || []).find((l) => (windowMinutes(l) ?? 0) >= week);
  const pct = (left, limit) => (limit > 0 && left != null ? Math.max(0, Math.round(left / limit * 100)) : null);
  if (entry) {
    const remainingPct = pct(num(entry.detail?.remaining), num(entry.detail?.limit));
    if (remainingPct != null) return { remainingPct, resetTime: entry.detail?.resetTime || null };
  }
  const limit = num(j?.usage?.limit), used = num(j?.usage?.used);
  if (limit > 0 && used != null) return { remainingPct: pct(limit - used, limit), resetTime: j.usage.resetTime || null };
  const ratio = num(j?.usages?.limit_7d?.used_ratio);
  if (ratio != null) return { remainingPct: Math.max(0, Math.round((1 - ratio) * 100)), resetTime: j.usages.limit_7d.reset_time || null };
  return null;
}

/// "The quota will reset at 09-09 14:32:00 UTC." — Qwen omits the year, so assume the current one
/// and roll forward when that lands in the past (the plan resets ahead of now, never behind it).
export function qwenResetFromMessage(msg, now = Date.now()) {
  const m = /reset at (\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))? UTC/i.exec(String(msg || ""));
  if (!m) return null;
  const [, mo, d, h, mi, s] = m;
  const at = (year) => Date.UTC(year, Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s || 0));
  const year = new Date(now).getUTCFullYear();
  const t = at(year);
  return Number.isFinite(t) ? (t >= now ? t : at(year + 1)) : null;
}

// thresholds: prepaid by currency, quota by percent-remaining. Override via config.json `lowBalance`
// (currency keys) and `lowQuotaPct`.
export const DEFAULT_LOW = { USD: 5, CNY: 35, EUR: 5 };
export const DEFAULT_LOW_QUOTA_PCT = 15;

export function isLow(entry, thresholds = DEFAULT_LOW, quotaPct = DEFAULT_LOW_QUOTA_PCT) {
  if (!entry || !entry.ok) return false;
  if (entry.kind === "quota") return entry.remainingPct != null && entry.remainingPct < quotaPct;
  // A usage window is LOW when what remains of it dips under the same quota threshold — 90% used
  // on the 5h window is exactly the moment to know before firing a crew.
  if (entry.kind === "windows") return (entry.windows || []).some((w) => w.usedPct != null && (100 - w.usedPct) < quotaPct || w.locked);
  if (entry.remaining == null) return false;   // prepaid unlimited/unknown
  const t = thresholds[entry.currency] ?? thresholds.USD ?? 5;
  return entry.remaining < t;
}

// Fetch credit ONLY for the providers the user configured in `trantor profile` (opts.only = the set of
// profile provider names). An adapter runs only if it serves a configured provider AND its key is in the
// env — so a stray OPENROUTER_API_KEY in a dev's .env is NOT reported unless they actually run OpenRouter
// through Trantor. If `only` is omitted (no profile yet), nothing is fetched — better empty than wrong.

// The operator's own Claude Code OAuth token: the credentials file first, then the keychain item
// Claude Code writes on macOS. Used ONLY to read the subscription's usage windows.
async function claudeOAuthToken(home = homedir()) {
  try {
    const { readFileSync: rf, existsSync: ex } = await import("node:fs");
    const { join: j } = await import("node:path");
    const p = j(home, ".claude", ".credentials.json");
    if (ex(p)) {
      const t = JSON.parse(rf(p, "utf8"))?.claudeAiOauth?.accessToken;
      if (t) return t;
    }
  } catch {}
  try {
    const { execFileSync } = await import("node:child_process");
    const out = execFileSync("security", ["find-generic-password", "-s", "Claude Code-credentials", "-w"], { encoding: "utf8", timeout: 4000 }).trim();
    return JSON.parse(out)?.claudeAiOauth?.accessToken || null;
  } catch { return null; }
}

export async function fetchBalances(env = process.env, opts = {}) {
  const identities = new Map();
  const identityFor = provider => readProviderIdentity({ provider, env, home: opts.home ?? homedir() });
  const only = Array.isArray(opts.only) ? new Set(opts.only.map((s) => String(s).toLowerCase())) : null;
  const jobs = ADAPTERS.map(async (a) => {
    const names = (a.match || [a.provider]).map((s) => s.toLowerCase());
    if (!only || !names.some((n) => only.has(n))) return null;   // not a Trantor-configured provider → skip
    const envKey = a.envKeys.find((k) => env[k]);
    if (!envKey && !a.keyless) return null;                      // configured but no key in env → can't query
    identities.set(a.provider, identityFor(a.provider));
    const base = { provider: a.provider, label: a.label, kind: a.kind, via: envKey || "oauth" };
    // `env` rides along for adapters that read more than a key (Qwen's base URL); the rest ignore it.
    try { return { ...base, ok: true, ...(await a.fetch(envKey ? env[envKey] : undefined, env, opts)) }; }
    catch (e) { return { ...base, via: e?.via || base.via, ok: false, error: String(e?.message || e) }; }
  });
  const rows = (await Promise.all(jobs)).filter(Boolean);
  // Codex: no public balance API, so the CLI's own token reads the ChatGPT usage windows (#5570);
  // unreachable → the flat subscription row. Profile-gated like every adapter: no profile, no row.
  if (only && (only.has("codex") || only.has("openai"))) {
    identities.set("codex", identityFor("codex"));
    try {
      const { existsSync, readFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { homedir } = await import("node:os");
      const authPath = join(env.CODEX_HOME || join(opts.home ?? homedir(), ".codex"), "auth.json");
      if (existsSync(authPath)) {
        const base = { provider: "codex", label: "Codex", via: "codex login", ok: true };
        try {
          const tok = JSON.parse(readFileSync(authPath, "utf8"))?.tokens || {};
          if (!tok.access_token) throw new Error("no codex token");
          const r = await fetch("https://chatgpt.com/backend-api/wham/usage", {
            headers: {
              authorization: `Bearer ${tok.access_token}`,
              "ChatGPT-Account-Id": tok.account_id || "",
              "User-Agent": "codex-cli", "OpenAI-Beta": "codex-1", originator: "Codex Desktop",
            },
            signal: AbortSignal.timeout(8000),
          });
          if (!r.ok) throw new Error(`wham/usage ${r.status}`);
          const d = await r.json();
          const win = (w, fallbackName) => {
            if (!w || w.used_percent == null) return null;
            const secs = Number(w.limit_window_seconds) || 0;
            const name = secs === 604800 ? "7d" : secs > 0 && secs <= 21600 ? "5h"
              : secs > 0 ? `${Math.round(secs / 3600)}h` : fallbackName;
            return { name, usedPct: Math.round(w.used_percent),
                     resetsAt: w.reset_at ? Number(w.reset_at) * 1000 : null, locked: null };
          };
          const windows = [win(d.rate_limit?.primary_window, "5h"), win(d.rate_limit?.secondary_window, "7d")].filter(Boolean);
          if (!windows.length) throw new Error("no usage windows in response");
          rows.push({ ...base, kind: "windows", plan: d.plan_type ? `ChatGPT ${d.plan_type}` : "OpenAI subscription", windows });
        } catch (error) {
          rows.push({ ...base, kind: "subscription", ok: false,
            plan: "OpenAI subscription", error: `usage endpoint unreachable: ${error.message}` });
        }
      }
    } catch { /* no fs access → no row, never an error */ }
  }
  return rows.map(row => {
    const identity = identityFor(row.provider);
    const subject = identities.get(row.provider)?.subject === identity.subject ? identity.subject : null;
    const entry = { ...row, subjectReason: subject ? null : `subject_unavailable:${row.provider}` };
    // Public CLI/provider JSON must omit subjects; only snapshotPayload publishes them to the bridge.
    Object.defineProperty(entry, 'subject', { value: subject, enumerable: false });
    return entry;
  });
}

function fmtUsageAge(ms) {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  return `${Math.round(ms / 3_600_000)}h`;
}

// human one-liner for a credit entry (CLI + warning line)
export function fmtBalance(e) {
  const via = e.via ? ` · via ${e.via}` : "";
  if (!e.ok) return `${e.label}: ⚠ ${e.error}${via}`;
  if (e.kind === "quota") {
    // #7413 — a missing number with an adapter detail (qwen's active plan) prints the detail, so
    // the CLI line and the app chip agree; "quota unknown" is for a gauge nobody could read.
    if (e.remainingPct == null) return `${e.label}${e.plan ? " (" + e.plan + ")" : ""}: ${e.detail || "quota unknown"}${via}`;
    const reset = e.resetTime ? ` · resets ${fmtReset(e.resetTime)}` : "";
    const window = e.window ? ` in ${e.window} window` : "";
    return `${e.label}${e.plan ? " (" + e.plan + ")" : ""}: ${e.remainingPct}% left${window}${reset}${via}`;
  }
  if (e.kind === "windows") {
    const parts = (e.windows || []).map((w) => {
      const age = w.ageMs != null ? ` · ${fmtUsageAge(w.ageMs)} old` : "";
      return `${w.name} ${w.usedPct}% used${age}${w.stale ? " · STALE" : ""}${w.resetsAt ? " · resets " + fmtReset(w.resetsAt) : ""}${w.locked ? " · LOCKED" : ""}`;
    });
    return `${e.label}: ${parts.join("  ·  ") || "windows unknown"}${via}`;
  }
  if (e.kind === "subscription") return `${e.label}: ${e.plan || "subscription"} (${e.note || "no balance API"})${via}`;
  const sym = e.currency === "CNY" ? "¥" : e.currency === "EUR" ? "€" : "$";
  if (e.unlimited || e.remaining == null) return `${e.label}: ${e.kind === "prepaid" ? "no limit / unknown" : e.kind}${via}`;
  const amt = e.remaining.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${e.label}: ${sym}${amt} ${e.currency} left${via}`;
}

// exported for the provider registry (#6390): state reasons append the same reset short-form
// the balances rows print, so status and balances can never disagree about a reset date.
// Reset times arrive as epoch ms, epoch SECONDS (Claude Code's statusline) or ISO strings.
// A number below 1e12 cannot be a plausible ms reset (that is 2001), so it is seconds.
export function resetMs(t) {
  if (t == null || t === "") return null;
  const n = Number(t);
  const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(t);
  return !ms || isNaN(ms) ? null : ms;
}

export function fmtReset(t) {
  const ms = resetMs(t);
  if (!ms || isNaN(ms)) return "";
  const hrs = (ms - Date.now()) / 3600e3;
  if (hrs < 0) return "soon";
  if (hrs < 48) return `${Math.round(hrs)}h`;
  return `${Math.round(hrs / 24)}d`;
}

// The snapshot a machine pushes to a hub: its balances plus the machine key and the provider
// profile, so a shared hub can keep one snapshot per machine and filter by that machine's profile.
export function snapshotPayload(balances, { machine, profile, by, ts = Date.now() }) {
  const host = String(machine || "").trim();
  const entries = balances.map(entry => {
    const row = { ...entry };
    if (host && !row.machine) row.machine = host;
    if (Object.hasOwn(entry, 'subject')) row.subject = entry.subject;
    return row;
  });
  const snap = { balances: entries, ts, machine: host, profile: profile ?? {} };
  if (by) snap.by = by;
  return snap;
}
