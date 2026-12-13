import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { relayUrl, signedPost } from "../hooks/lib/api.mjs";
import { load } from "./identity.mjs";
import { busDir, readConfig } from "./project.mjs";
import { refreshUsageWindowAges } from "./balances.mjs";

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

export function reconcileBudgetSnapshot(snapshot, cached = {}, now = Date.now()) {
  const previous = cached?.machine === snapshot.machine && cached.providers && !Array.isArray(cached.providers)
    ? cached.providers
    : {};
  const rows = Array.isArray(snapshot.balances) ? snapshot.balances : [];
  if (!rows.length) {
    const reason = String(snapshot.probeError || "provider probe returned no rows").slice(0, 500);
    const kept = Object.values(previous).map(row => staleRow(row, row.observedAt, reason, now));
    return { snapshot: { ...snapshot, balances: kept }, cache: { machine: snapshot.machine, providers: previous } };
  }
  const providers = {};
  const balances = rows.map(row => {
    const provider = String(row?.provider || "");
    const good = previous[provider];
    if (row?.ok === false) {
      if (good) {
        const stale = staleRow(good, good.observedAt, failureReason(row), now);
        providers[provider] = good;
        return stale;
      }
      return { ...row, stale: true, observedAt: null, ageMs: null, probeError: failureReason(row) };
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
