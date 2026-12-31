import { homedir } from "node:os";
import { join } from "node:path";
import { providerBudgetState } from "./capacity.mjs";
import { asRecord, asString } from "./decode.mjs";
import { usableMachinesFromCapacity } from "./kimi-auth.mjs";
import { resolveKeys } from "./provider-keys.mjs";
import { providerStatus } from "./providers.mjs";
import { resolveSecrets } from "./secrets.mjs";

const PROVIDER_ALIASES = {
  agy: "agy", gemini: "agy", anthropic: "claude", claude: "claude", codex: "codex", deepseek: "deepseek", dsh: "deepseek",
  glm: "zai", kimi: "kimi", openai: "codex", openrouter: "openrouter", qwen: "qwen",
  zai: "zai", "zai-coding-plan": "zai", zhipu: "zai",
};
const AGENT_BY_PROVIDER = {
  claude: "claude", codex: "codex", deepseek: "deepseek", dsh: "dsh",
  agy: "gemini", gemini: "gemini", kimi: "kimi", openrouter: "openrouter", qwen: "qwen", zai: "glm",
};
const NATIVE_CLI_AGENTS = new Set(["claude", "codex", "kimi", "gemini"]);
const AGENT_PRIORITY = ["codex", "kimi", "glm", "deepseek", "openrouter", "qwen", "dsh", "claude"];
const NON_SEAT_PROVIDERS = new Set(["moonshot"]);

export const MAX_INVENTORY_LINES = 8;

const numOrNull = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : null);

export function canonicalProvider(name) {
  const key = String(name || "").trim().toLowerCase();
  return PROVIDER_ALIASES[key] || key;
}

export function agentForProvider(provider) {
  const canon = canonicalProvider(provider);
  return AGENT_BY_PROVIDER[canon] || canon;
}

export function providerForSpec(spec) {
  const raw = String(spec || "").trim();
  if (!raw) return "";
  const at = raw.indexOf(":");
  const agent = (at >= 0 ? raw.slice(0, at) : raw).toLowerCase();
  if (NATIVE_CLI_AGENTS.has(agent) || at < 0) return canonicalProvider(agent);
  const provPart = raw.slice(at + 1).split("/")[0];
  return canonicalProvider(provPart || agent);
}

function compareAgents(a, b) {
  const ra = AGENT_PRIORITY.indexOf(a);
  const rb = AGENT_PRIORITY.indexOf(b);
  return ((ra >= 0 ? ra : AGENT_PRIORITY.length) - (rb >= 0 ? rb : AGENT_PRIORITY.length)) || a.localeCompare(b);
}

function collectMachines(capRec, v1) {
  const map = new Map();
  const ingest = (rows) => {
    const anyCap = rows.some(m => (numOrNull(m?.maxSeats) ?? 0) > 0);
    for (const m of rows) {
      const id = (asString(m?.machine) || asString(m?.id) || "").trim();
      if (!id) continue;
      const key = id.toLowerCase();
      const active = numOrNull(m.activeSeats) ?? numOrNull(m.seatsOnline) ?? numOrNull(m.seats) ?? 0;
      const rawMax = numOrNull(m.maxSeats);
      const maxSeats = rawMax != null && (rawMax > 0 || anyCap) ? rawMax : null;
      const prev = map.get(key);
      if (prev) {
        if (maxSeats != null) prev.maxSeats = maxSeats;
        if (m.activeSeats != null) prev.activeSeats = Math.max(prev.activeSeats, active);
      } else {
        map.set(key, { id, activeSeats: active, maxSeats, providers: new Map() });
      }
    }
  };
  ingest(Array.isArray(capRec.machines) ? capRec.machines : []);
  if (v1?.schemaVersion === 1 && Array.isArray(v1?.snapshot?.machines)) ingest(v1.snapshot.machines);
  return map;
}

function attachMachineProviders(machineMap, capRec, nowMs) {
  const budgets = asRecord(capRec.budgets);
  const topProviders = Array.isArray(budgets?.providers) ? budgets.providers : [];
  const topByKey = new Map();
  const fresh = row => row?.ageMs == null || Number(row.ageMs) < 86_400_000;
  for (const p of topProviders.filter(fresh)) {
    const m = asString(p?.machine)?.trim().toLowerCase();
    const prov = canonicalProvider(asString(p?.provider) || "");
    if (m && prov) topByKey.set(`${m}\u0000${prov}`, p);
  }
  const ensure = (name, allowCreate) => {
    const id = String(name || "").trim();
    const key = id.toLowerCase();
    if (!id) return null;
    if (machineMap.has(key) || !allowCreate) return machineMap.get(key) || null;
    const created = { id, activeSeats: 0, maxSeats: null, providers: new Map() };
    machineMap.set(key, created);
    return created;
  };
  const evalRow = (raw) => {
    const provider = canonicalProvider(asString(raw?.provider) || "");
    return provider ? { provider, agent: agentForProvider(provider), resetAt: raw.resetTime ?? raw.windows?.find(w => !w.scoped)?.resetsAt, ...providerBudgetState(raw, { nowMs }) } : null;
  };
  for (const snap of Array.isArray(budgets?.snapshots) ? budgets.snapshots : []) {
    if (!fresh(snap)) continue;
    const mName = asString(snap?.machine)?.trim() || "";
    if (!mName) continue;
    const rows = (Array.isArray(snap?.providers) ? snap.providers : []).map(raw => {
      const prov = canonicalProvider(asString(raw?.provider) || "");
      const hasDetail = Boolean(raw?.kind || raw?.remainingPct != null || raw?.remaining != null || raw?.error || raw?.windows?.length);
      const enrich = !hasDetail ? topByKey.get(`${mName.toLowerCase()}\u0000${prov}`) : null;
      return evalRow(enrich ? { ...enrich, ...raw, ok: raw.ok } : raw);
    }).filter(Boolean);
    const machine = ensure(mName, rows.some(r => r.usable) || machineMap.size === 0);
    if (machine) for (const item of rows) machine.providers.set(item.provider, item);
  }
  for (const p of topProviders.filter(fresh)) {
    const mName = asString(p?.machine)?.trim() || "";
    const item = mName ? evalRow(p) : null;
    const machine = item ? ensure(mName, item.usable || machineMap.size === 0) : null;
    if (machine && !machine.providers.has(item.provider)) machine.providers.set(item.provider, item);
  }
}

export function extractMachineInventory(capacity, { v1 = null, localNames = [], nowMs } = {}) {
  const capRec = asRecord(capacity);
  if (!capRec) return { ok: false, machines: [] };
  const effectiveNow = numOrNull(nowMs) ?? numOrNull(capRec.ts) ?? Date.now();
  const localSet = new Set((localNames || []).map(v => String(v || "").trim().toLowerCase()).filter(Boolean));
  const machineMap = collectMachines(capRec, v1);
  attachMachineProviders(machineMap, capRec, effectiveNow);
  const machines = [...machineMap.values()].map(m => {
    const providers = [...m.providers.values()].sort((a, b) => compareAgents(a.agent, b.agent));
    const freeSlots = m.maxSeats != null ? Math.max(0, m.maxSeats - m.activeSeats) : null;
    return {
      id: m.id, isLocal: localSet.has(m.id.toLowerCase()), activeSeats: m.activeSeats, maxSeats: m.maxSeats,
      freeSlots, hasFreeSlots: freeSlots == null ? true : freeSlots > 0,
      providers, usableProviders: providers.filter(p => p.usable), unusableProviders: providers.filter(p => !p.usable),
    };
  });
  return { ok: true, machines };
}

export function formatCapacityUnavailable(reason = "hub unreachable") {
  const why = String(reason || "").replace(/\s+/g, " ").trim().slice(0, 80) || "hub unreachable";
  return [`Capacity: unavailable (${why}) — run \`trantor capacity\` to inspect machines and quotas.`];
}

export function formatCapacityInventory(capacity, { v1 = null, localNames = [], nowMs, maxLines = MAX_INVENTORY_LINES } = {}) {
  const inv = extractMachineInventory(capacity, { v1, localNames, nowMs });
  if (!inv.ok) return formatCapacityUnavailable("hub unreachable");
  if (!inv.machines.length) return ["Capacity (hub): no machines reported yet — run `trantor capacity` to inspect local providers."];
  const available = inv.machines.filter(m => m.hasFreeSlots);
  if (!available.length) return [`Capacity (hub): no machines with free seat slots (${inv.machines.length} full) — run \`trantor capacity\`.`];
  available.sort((a, b) =>
    (Number(b.usableProviders.length > 0) - Number(a.usableProviders.length > 0))
    || (a.isLocal !== b.isLocal ? (a.isLocal ? -1 : 1) : a.id.localeCompare(b.id)),
  );
  const cap = Math.max(2, Number(maxLines) || MAX_INVENTORY_LINES);
  const limit = available.length <= cap - 1 ? available.length : cap - 2;
  const lines = ["Capacity (hub):"];
  for (const m of available.slice(0, limit)) {
    const slotText = m.maxSeats != null ? `${m.freeSlots}/${m.maxSeats} free` : `${m.activeSeats} ${m.activeSeats === 1 ? "seat" : "seats"} online`;
    const slots = m.isLocal ? `this machine, ${slotText}` : slotText;
    const seatable = m.usableProviders.filter(p => !NON_SEAT_PROVIDERS.has(p.provider));
    const shown = seatable.length ? seatable : m.usableProviders;
    if (shown.length) {
      const best = [...shown].sort((a, b) => (Number(a.low) - Number(b.low)) || compareAgents(a.agent, b.agent))[0];
      const cmd = m.isLocal ? `trantor up ${best.agent}` : `trantor up --machine ${m.id} ${best.agent}`;
      lines.push(`- ${m.id} (${slots}): ${shown.map(p => `${p.agent} (${p.quotaLabel})`).join(", ")} — \`${cmd}\``);
    } else if (m.unusableProviders.length) {
      const why = m.unusableProviders.slice(0, 3).map(p => `${p.agent} ${p.state === "out_of_quota" ? "out of quota" : p.state === "signed_out" ? "signed out" : "unavailable"}`).join(", ");
      lines.push(`- ${m.id} (${slots}): no usable providers (${why})`);
    } else {
      lines.push(`- ${m.id} (${slots}): providers unknown — \`${m.isLocal ? "trantor up <agent>" : `trantor up --machine ${m.id} <agent>`}\``);
    }
  }
  if (available.length > limit) lines.push(`… and ${available.length - limit} more machine(s) — run \`trantor capacity\`.`);
  return lines;
}

/** Where the sign-in check looks. Only another home is a drill, which must not reach this person's keychain.
 *  A copy of the environment is still this person: `trantor up` hands one on (#18794). */
export function statusSource(home, env) {
  const files = [join(home, ".token-scrooge", ".env"), join(home, ".agent-bus", ".env")];
  if (home !== homedir()) return { home, env: resolveKeys(env, files) };
  return env === process.env ? {} : { env: resolveKeys(env, files, resolveSecrets()) };
}

export async function localProviderIssue(spec, { capacity = null, localNames = [], home = homedir(), env = process.env, nowMs } = {}) {
  const provider = providerForSpec(spec);
  if (!provider) return null;
  const effectiveNow = numOrNull(nowMs) ?? numOrNull(capacity?.ts) ?? Date.now();
  const opts = {
    only: [provider], now: effectiveNow, kimiMachines: [],
    path: asString(env?.PATH) || process.env.PATH,
    probe: async () => ({ provider, ok: true, kind: "subscription", plan: "local" }),
  };
  Object.assign(opts, statusSource(home, env));
  const [statusRow] = await providerStatus(opts);
  const signedIn = !statusRow ? null
    : statusRow.auth.present && statusRow.state !== "expired" ? true
      : statusRow.state === "not_logged_in" || statusRow.state === "expired" || (!statusRow.auth.present && Boolean(statusRow.auth.artifact)) ? false
        : null;
  const inv = capacity ? extractMachineInventory(capacity, { localNames, nowMs: effectiveNow }) : { ok: false, machines: [] };
  const snapEntry = inv.ok ? inv.machines.filter(m => m.isLocal).flatMap(m => m.providers).find(p => p.provider === provider) || null : null;
  if (signedIn === false) return { spec, provider, state: "signed_out", detail: "" };
  if (snapEntry?.state === "out_of_quota") return { spec, provider, state: "out_of_quota", detail: snapEntry.detail || snapEntry.quotaLabel };
  if (snapEntry?.state === "signed_out" && signedIn !== true) return { spec, provider, state: "signed_out", detail: snapEntry.detail || "" };
  return null;
}

export function remoteAlternatives(capacity, spec, { exclude = [], nowMs } = {}) {
  const provider = providerForSpec(spec);
  if (!provider || !capacity) return [];
  const effectiveNow = numOrNull(nowMs) ?? numOrNull(capacity?.ts) ?? Date.now();
  return usableMachinesFromCapacity(capacity, provider, { exclude, classify: providerBudgetState, nowMs: effectiveNow })
    .map(({ entry: _entry, ...row }) => ({ ...row, command: `trantor up --machine ${row.machine} ${spec}` }));
}

export function formatAlternativeHint(issue, alternatives) {
  if (!issue || !Array.isArray(alternatives) || !alternatives.length) return "";
  const stateText = issue.state === "out_of_quota" ? "out of quota" : "signed out";
  const detail = issue.detail ? ` (${issue.detail})` : "";
  const where = alternatives.map(a => a.quota && a.quota !== "ok" ? `${a.machine} (${a.quota})` : a.machine).join(", ");
  return `[crew] ${issue.spec} is ${stateText} on this machine${detail}; usable on ${where} — run: ${alternatives[0].command}`;
}
