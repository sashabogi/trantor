import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { relayUrl, signedPost } from "../hooks/lib/api.mjs";
import { load } from "./identity.mjs";
import { busDir, readConfig } from "./project.mjs";
import { keptReadingExpired, refreshUsageWindowAges } from "./balances.mjs";

const failureReason = row => String(row?.error || row?.note || "provider probe failed").slice(0, 500);
const staleRow = (row, observedAt, reason, now) => ({
  ...refreshUsageWindowAges(row, now),
  ok: row.ok !== false,
  stale: true,
  observedAt: observedAt ?? null,
  ageMs: observedAt == null ? null : Math.max(0, now - observedAt),
  probeError: reason,
  error: reason,
});

// #17509: a reading that outlived its window (keptReadingExpired) is never served as a number again.
// What ships instead is the provider's identity around the probe's own failure, so the footer,
// `trantor capacity` and the dispatcher all see the login or endpoint state — never a percent that
// stopped being true days ago wearing a fresh snapshot ts.
const deadRow = (good, reason) => ({
  provider: good.provider, label: good.label, kind: good.kind, via: good.via ?? null, plan: good.plan ?? null,
  ok: false, stale: true, observedAt: null, ageMs: null, probeError: reason, error: reason,
});

export function reconcileBudgetSnapshot(snapshot, cached = {}, now = Date.now()) {
  const previous = cached?.machine === snapshot.machine && cached.providers && !Array.isArray(cached.providers)
    ? cached.providers
    : {};
  const rows = Array.isArray(snapshot.balances) ? snapshot.balances : [];
  const keep = row => !keptReadingExpired(row, now);
  if (!rows.length) {
    const reason = String(snapshot.probeError || "provider probe returned no rows").slice(0, 500);
    const prior = Object.values(previous);
    const providers = Object.fromEntries(prior.filter(keep).map(row => [row.provider, row]));
    const balances = prior.map(row => keep(row) ? staleRow(row, row.observedAt, reason, now) : deadRow(row, reason));
    return { snapshot: { ...snapshot, balances }, cache: { machine: snapshot.machine, providers } };
  }
  const providers = {};
  const balances = rows.map(row => {
    const provider = String(row?.provider || "");
    const good = previous[provider];
    if (row?.ok === false) {
      const reason = failureReason(row);
      // Kept only while it still describes now: inside the footer's stale horizon, and — for a quota
      // window — only until its reset passes. Past that the failure itself is the honest row.
      if (good && keep(good)) {
        providers[provider] = good;
        return staleRow(good, good.observedAt, reason, now);
      }
      return { ...row, stale: true, observedAt: null, ageMs: null, probeError: reason };
    }
    const observed = refreshUsageWindowAges({ ...row, observedAt: now, stale: false, ageMs: 0 }, now);
    delete observed.probeError;
    providers[provider] = observed;
    return observed;
  });
  return { snapshot: { ...snapshot, balances }, cache: { machine: snapshot.machine, providers } };
}

export function readBudgetCache(cachePath) {
  try { return JSON.parse(readFileSync(cachePath, "utf8")); }
  catch { return {}; }
}

function writeBudgetCache(cachePath, cache) {
  try {
    mkdirSync(dirname(cachePath), { recursive: true });
    const temporary = `${cachePath}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(cache, null, 2) + "\n", { mode: 0o600 });
    renameSync(temporary, cachePath);
  } catch {}
}

export async function publishBudgetSnapshot(snapshot, { cachePath = join(busDir(), "balances-last-good.json"), now = Date.now, ...options } = {}) {
  const reconciled = reconcileBudgetSnapshot(snapshot, readBudgetCache(cachePath), now());
  writeBudgetCache(cachePath, reconciled.cache);
  return publishBalanceSnapshot(reconciled.snapshot, options);
}

const normalizeHub = url => String(url || "").trim().replace(/\/+$/, "");

export function publishTargets({ projectHub = relayUrl(), config = readConfig() } = {}) {
  const targets = ["/balances"];
  const configured = normalizeHub(config?.url);
  const primary = normalizeHub(projectHub);
  if (configured && /^https?:\/\//.test(configured) && configured !== primary) {
    targets.push(`${configured}/balances`);
  }
  return targets;
}

export function fallbackOwnerSession({ config = readConfig(), env = process.env, loadKey = load } = {}) {
  const owner = String(env.RELAY_OWNER_IDENTITY || config?.ownerIdentity || "").trim();
  if (!owner || owner === String(env.RELAY_SESSION || "").trim()) return "";
  return loadKey(owner) ? owner : "";
}

export async function publishBalanceSnapshot(snapshot, {
  post = signedPost,
  required = false,
  timeoutMs = 2500,
  targets = publishTargets(),
  fallbackSession,
} = {}) {
  const failures = [];
  let accepted = false;
  let projectAccepted = false;
  const fallback = fallbackSession !== undefined ? String(fallbackSession || "").trim() : fallbackOwnerSession();
  for (const target of targets) {
    try {
      let result = await post(target, snapshot, { timeoutMs });
      if (!result?.ok && (result?.status === 401 || result?.status === 403) && fallback) {
        result = await post(target, snapshot, { timeoutMs, session: fallback });
      }
      if (result?.ok) {
        accepted = true;
        if (target === "/balances") projectAccepted = true;
        continue;
      }
      failures.push(`${target}: hub ${result?.status ?? 0}`);
    } catch (error) {
      failures.push(`${target}: ${error.message}`);
    }
  }
  if (required && !projectAccepted) throw new Error(`snapshot was not accepted by the project hub (${failures.join("; ")})`);
  return accepted;
}
