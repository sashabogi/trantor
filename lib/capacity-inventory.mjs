import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { resetMs } from "./balances.mjs";
import { asRecord, asString } from "./decode.mjs";
import { load } from "./identity.mjs";
import { readKimiAuth } from "./kimi-auth.mjs";
import { machineLabel } from "./machine-label.mjs";
import { resolveKeys } from "./provider-keys.mjs";
import { sfetchJson } from "./signed-fetch.mjs";

const PROVIDER_ALIASES = {
  anthropic: "claude",
  claude: "claude",
  codex: "codex",
  deepseek: "deepseek",
  dsh: "deepseek",
  glm: "zai",
  kimi: "kimi",
  openai: "codex",
  openrouter: "openrouter",
  qwen: "qwen",
  zai: "zai",
  "zai-coding-plan": "zai",
  zhipu: "zai",
};

const AGENT_BY_PROVIDER = {
  claude: "claude",
  codex: "codex",
  deepseek: "deepseek",
  dsh: "dsh",
  gemini: "gemini",
  kimi: "kimi",
  openrouter: "openrouter",
  qwen: "qwen",
  zai: "glm",
};

const NATIVE_CLI_AGENTS = new Set(["claude", "codex", "kimi", "gemini"]);
const AGENT_PRIORITY = ["codex", "kimi", "glm", "deepseek", "openrouter", "qwen", "dsh", "claude"];
const NON_SEAT_PROVIDERS = new Set(["moonshot", "agy"]);
const QUOTA_ERR_RE = /429|quota|exhausted|rate.?limit|out of|spent|insufficient_quota|limit reached|locked/i;
const AUTH_ERR_RE = /signed out|no token|no credential|not logged in|401|403|invalid|unauthorized|rejected|expired|login|log in/i;

export const MAX_INVENTORY_LINES = 8;

function finiteNumber(value) {
  if (value == null || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function readJsonRecord(filePath) {
  try {
    const parsed = asRecord(JSON.parse(readFileSync(filePath, "utf8")));
    return parsed && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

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
  const colonAt = raw.indexOf(":");
  const agent = (colonAt >= 0 ? raw.slice(0, colonAt) : raw).toLowerCase();
  const field = colonAt >= 0 ? raw.slice(colonAt + 1) : "";
  if (NATIVE_CLI_AGENTS.has(agent)) return canonicalProvider(agent);
  if (field) {
    const slashAt = field.indexOf("/");
    const provPart = slashAt >= 0 ? field.slice(0, slashAt) : field;
    if (provPart) return canonicalProvider(provPart);
  }
  return canonicalProvider(agent);
}

function resolveBusDir(home, env, explicit = "") {
  if (explicit) return explicit;
  const envBus = asString(env?.AGENT_BUS_DIR);
  if (envBus && (home === homedir() || envBus.startsWith(home))) return envBus;
  return join(home, ".agent-bus");
}

export function localMachineNames({ config = {}, env = process.env, home = homedir(), busDir = "" } = {}) {
  const names = [];
  const seen = new Set();
  const add = (raw) => {
    const text = String(raw || "").trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) return;
    seen.add(key);
    names.push(text);
  };
  add(machineLabel(config));
  add(asString(config?.machineLabel));
  add(asString(env?.RELAY_HOST_ID));
  const isDefaultHome = home === homedir();
  const dir = resolveBusDir(home, env, busDir);
  try { add(readFileSync(join(dir, "machine-id"), "utf8").trim()); } catch {}
  if (isDefaultHome && !asString(env?.AGENT_BUS_DIR)) add(String(hostname() || "").split(".")[0]);
  return names;
}

function fmtResetAt(target, nowMs) {
  const ms = resetMs(target);
  if (!ms) return "";
  const hrs = (ms - nowMs) / 3600e3;
  if (hrs <= 0) return "soon";
  if (hrs < 1) return `${Math.max(1, Math.round(hrs * 60))}m`;
  if (hrs < 48) return `${Math.round(hrs)}h`;
  return `${Math.round(hrs / 24)}d`;
}

function isFutureReset(target, nowMs) {
  const ms = resetMs(target);
  return ms == null || ms > nowMs;
}

function shortError(raw) {
  return String(raw || "").replace(/\s+/g, " ").trim().slice(0, 80);
}

function currencySymbol(currency) {
  if (currency === "CNY") return "¥";
  if (currency === "EUR") return "€";
  return "$";
}

export function classifyProviderEntry(entry, { nowMs = Date.now() } = {}) {
  const rec = asRecord(entry);
  const rawProvider = asString(rec?.provider) || "";
  const provider = canonicalProvider(rawProvider);
  const agent = agentForProvider(provider);
  if (!rec || !provider) {
    return { provider, agent, usable: false, low: false, state: "unusable", quotaLabel: "unknown", detail: "" };
  }
  const via = asString(rec.via) || "";
  if (provider === "kimi" && via === "KIMI_API_KEY") {
    return { provider, agent, usable: false, low: false, state: "unusable", quotaLabel: "API key only", detail: "needs kimi login" };
  }
  if (rec.ok === false) {
    const err = shortError(rec.error);
    if (QUOTA_ERR_RE.test(err)) {
      return { provider, agent, usable: false, low: false, state: "out_of_quota", quotaLabel: "out of quota", detail: err };
    }
    if (AUTH_ERR_RE.test(err)) {
      return { provider, agent, usable: false, low: false, state: "signed_out", quotaLabel: "signed out", detail: err };
    }
    return { provider, agent, usable: false, low: false, state: "unusable", quotaLabel: "unavailable", detail: err };
  }
  const kind = asString(rec.kind) || "";
  const low = rec.low === true;

  if (kind === "windows" || (Array.isArray(rec.windows) && rec.windows.length > 0)) {
    const allWins = Array.isArray(rec.windows) ? rec.windows.filter(w => asRecord(w)) : [];
    const coreWins = allWins.filter(w => w.scoped !== true);
    const wins = coreWins.length ? coreWins : allWins;
    const exhausted = wins.find(w => {
      const used = finiteNumber(w.usedPct);
      const active = isFutureReset(w.resetsAt, nowMs);
      return active && (Boolean(w.locked) || (used != null && used >= 100));
    });
    if (exhausted) {
      const name = asString(exhausted.name) || "window";
      const used = finiteNumber(exhausted.usedPct);
      const reset = exhausted.resetsAt ? `, resets ${fmtResetAt(exhausted.resetsAt, nowMs)}` : "";
      const detail = `${name} ${exhausted.locked ? "locked" : `${Math.round(used ?? 100)}% used`}${reset}`;
      return { provider, agent, usable: false, low: false, state: "out_of_quota", quotaLabel: detail, detail };
    }
    const parts = wins.slice(0, 2).map(w => {
      const name = asString(w.name) || "win";
      const used = finiteNumber(w.usedPct);
      return used != null ? `${name} ${Math.round(used)}% used` : `${name} ok`;
    });
    const isLow = low || wins.some(w => { const used = finiteNumber(w.usedPct); return used != null && (100 - used) < 15; });
    const label = `${parts.join(", ") || "ok"}${isLow ? ", low" : ""}`;
    return { provider, agent, usable: true, low: isLow, state: "usable", quotaLabel: label, detail: "" };
  }

  if (kind === "quota" || rec.remainingPct != null) {
    const pct = finiteNumber(rec.remainingPct);
    if (pct != null && pct <= 0 && isFutureReset(rec.resetTime, nowMs)) {
      const reset = rec.resetTime ? `, resets ${fmtResetAt(rec.resetTime, nowMs)}` : "";
      const detail = `0% left${reset}`;
      return { provider, agent, usable: false, low: false, state: "out_of_quota", quotaLabel: detail, detail };
    }
    if (pct != null) {
      const isLow = low || pct < 15;
      return { provider, agent, usable: true, low: isLow, state: "usable", quotaLabel: `${Math.round(pct)}% left${isLow ? ", low" : ""}`, detail: "" };
    }
    const detailText = asString(rec.detail);
    return { provider, agent, usable: true, low, state: "usable", quotaLabel: detailText ? detailText.slice(0, 32) : "ok", detail: "" };
  }

  if (kind === "prepaid" || rec.remaining != null) {
    const rem = finiteNumber(rec.remaining);
    const sym = currencySymbol(asString(rec.currency) || "USD");
    if (rec.unlimited === true) {
      return { provider, agent, usable: true, low: false, state: "usable", quotaLabel: "unlimited", detail: "" };
    }
    if (rem != null && rem <= 0) {
      const detail = `${sym}0.00 left`;
      return { provider, agent, usable: false, low: false, state: "out_of_quota", quotaLabel: detail, detail };
    }
    if (rem != null) {
      return { provider, agent, usable: true, low, state: "usable", quotaLabel: `${sym}${rem.toFixed(2)}${low ? ", low" : ""}`, detail: "" };
    }
    return { provider, agent, usable: true, low, state: "usable", quotaLabel: "ok", detail: "" };
  }

  if (kind === "subscription") {
    const plan = asString(rec.plan);
    return { provider, agent, usable: true, low, state: "usable", quotaLabel: plan ? plan.slice(0, 24) : "plan", detail: "" };
  }

  return { provider, agent, usable: true, low, state: "usable", quotaLabel: "ok", detail: "" };
}

function hasQuotaFields(entry) {
  return Boolean(
    asString(entry?.kind)
    || entry?.remainingPct != null
    || entry?.remaining != null
    || entry?.unlimited === true
    || asString(entry?.error)
    || asString(entry?.detail)
    || asString(entry?.plan)
    || (Array.isArray(entry?.windows) && entry.windows.length > 0),
  );
}

function classifyV1Account(account, nowMs) {
  const provider = canonicalProvider(asString(account?.provider) || "");
  const agent = agentForProvider(provider);
  const windows = Array.isArray(account?.windows) ? account.windows : [];
  if (!provider || account?.status !== "verified") {
    return { provider, agent, usable: false, low: false, state: "unusable", quotaLabel: "unmapped", detail: "" };
  }
  const exhausted = windows.find(w => {
    const val = finiteNumber(w?.remaining?.value);
    const reserve = finiteNumber(w?.reserve) ?? 0;
    return val != null && val <= reserve && isFutureReset(w?.resetsAtMs, nowMs);
  });
  if (exhausted) {
    const detail = exhausted.unit === "usdMicros" ? "$0.00 left" : "0% left";
    return { provider, agent, usable: false, low: false, state: "out_of_quota", quotaLabel: detail, detail };
  }
  const parts = [];
  let low = false;
  for (const w of windows.slice(0, 2)) {
    const val = finiteNumber(w?.remaining?.value);
    if (val == null) continue;
    if (w.unit === "usdMicros") {
      const usd = val / 1e6;
      if (usd < 5) low = true;
      parts.push(`$${usd.toFixed(2)}`);
    } else if (w.unit === "quotaMillionths") {
      const pct = Math.round(val / 10_000);
      if (pct < 15) low = true;
      parts.push(`${pct}% left`);
    }
  }
  return { provider, agent, usable: true, low, state: "usable", quotaLabel: `${parts.join(", ") || "ok"}${low ? ", low" : ""}`, detail: "" };
}

function applyV1Overlay(machineMap, v1Snapshot, nowMs, addProvidersFromV1) {
  const v1Machines = Array.isArray(v1Snapshot?.machines) ? v1Snapshot.machines : [];
  const anyCap = v1Machines.some(m => (finiteNumber(m?.maxSeats) ?? 0) > 0);
  for (const vm of v1Machines) {
    const id = asString(vm?.id)?.trim() || "";
    if (!id) continue;
    const key = id.toLowerCase();
    const active = finiteNumber(vm.activeSeats) ?? 0;
    const rawMax = finiteNumber(vm.maxSeats);
    const cap = rawMax != null && (rawMax > 0 || anyCap) ? rawMax : null;
    const existing = machineMap.get(key);
    if (existing) {
      if (cap != null) existing.maxSeats = cap;
      if (existing.activeSeats == null) existing.activeSeats = active;
      else if (vm.activeSeats != null) existing.activeSeats = Math.max(existing.activeSeats, active);
    } else {
      machineMap.set(key, { id, activeSeats: active, maxSeats: cap, providers: new Map() });
    }
  }
  if (!addProvidersFromV1) return;
  const accounts = Array.isArray(v1Snapshot?.accounts) ? v1Snapshot.accounts : [];
  const accountById = new Map(accounts.map(a => [a?.id, a]));
  const attachAccount = (machineId, account) => {
    const key = String(machineId || "").trim().toLowerCase();
    if (!key || !account) return;
    const machine = machineMap.get(key);
    if (!machine) return;
    const classified = classifyV1Account(account, nowMs);
    if (classified.provider && !machine.providers.has(classified.provider)) {
      machine.providers.set(classified.provider, classified);
    }
  };
  for (const account of accounts) {
    for (const w of Array.isArray(account?.windows) ? account.windows : []) {
      const src = asString(w?.remaining?.source) || "";
      if (src.startsWith("balances:")) attachAccount(src.slice("balances:".length), account);
    }
  }
  for (const seat of Array.isArray(v1Snapshot?.seats) ? v1Snapshot.seats : []) {
    if (seat?.machine && seat?.accountId) attachAccount(seat.machine, accountById.get(seat.accountId));
  }
}

export function extractMachineInventory(capacity, { v1 = null, localNames = [], nowMs } = {}) {
  const capRec = asRecord(capacity);
  if (!capRec) return { ok: false, machines: [] };
  const isStandaloneV1 = capRec.schemaVersion === 1 && asRecord(capRec.snapshot) != null;
  const effectiveNow = finiteNumber(nowMs) ?? finiteNumber(capRec.ts) ?? finiteNumber(capRec.asOfMs) ?? Date.now();
  const localSet = new Set((localNames || []).map(v => String(v || "").trim().toLowerCase()).filter(Boolean));
  const machineMap = new Map();

  const rawMachines = Array.isArray(capRec.machines) ? capRec.machines : [];
  const anyRawCap = rawMachines.some(m => (finiteNumber(m?.maxSeats) ?? 0) > 0);
  for (const m of rawMachines) {
    const id = (asString(m?.machine) || asString(m?.id) || "").trim();
    if (!id) continue;
    const key = id.toLowerCase();
    const active = finiteNumber(m.activeSeats) ?? finiteNumber(m.seatsOnline) ?? finiteNumber(m.seats) ?? 0;
    const rawMax = finiteNumber(m.maxSeats);
    const maxSeats = rawMax != null && (rawMax > 0 || anyRawCap) ? rawMax : null;
    machineMap.set(key, { id, activeSeats: active, maxSeats, providers: new Map() });
  }

  const v1Envelope = isStandaloneV1 ? capRec : (asRecord(v1)?.schemaVersion === 1 ? v1 : null);
  if (v1Envelope?.snapshot) {
    applyV1Overlay(machineMap, v1Envelope.snapshot, effectiveNow, isStandaloneV1);
  }

  const budgets = asRecord(capRec.budgets);
  const topProviders = Array.isArray(budgets?.providers) ? budgets.providers : [];
  const topByMachineProv = new Map();
  for (const p of topProviders) {
    const m = asString(p?.machine)?.trim().toLowerCase();
    const prov = canonicalProvider(asString(p?.provider) || "");
    if (m && prov) topByMachineProv.set(`${m}\u0000${prov}`, p);
  }

  const ensureMachine = (name, allowCreate) => {
    const id = String(name || "").trim();
    const key = id.toLowerCase();
    if (!id) return null;
    if (machineMap.has(key)) return machineMap.get(key);
    if (!allowCreate) return null;
    const created = { id, activeSeats: 0, maxSeats: null, providers: new Map() };
    machineMap.set(key, created);
    return created;
  };

  const snapshots = Array.isArray(budgets?.snapshots) ? budgets.snapshots : [];
  for (const snap of snapshots) {
    const snapMachine = asString(snap?.machine)?.trim() || "";
    if (!snapMachine) continue;
    const entries = Array.isArray(snap?.providers) ? snap.providers : [];
    const classifiedEntries = entries.map(raw => {
      const prov = canonicalProvider(asString(raw?.provider) || "");
      const enrich = !hasQuotaFields(raw) ? topByMachineProv.get(`${snapMachine.toLowerCase()}\u0000${prov}`) : null;
      const merged = enrich ? { ...enrich, ...raw, ok: raw.ok } : raw;
      return classifyProviderEntry(merged, { nowMs: effectiveNow });
    }).filter(item => item.provider);
    const hasUsable = classifiedEntries.some(item => item.usable);
    const machine = ensureMachine(snapMachine, hasUsable || machineMap.size === 0);
    if (!machine) continue;
    for (const item of classifiedEntries) machine.providers.set(item.provider, item);
  }

  for (const p of topProviders) {
    const mName = asString(p?.machine)?.trim() || "";
    if (!mName) continue;
    const classified = classifyProviderEntry(p, { nowMs: effectiveNow });
    if (!classified.provider) continue;
    const machine = ensureMachine(mName, classified.usable || machineMap.size === 0);
    if (machine && !machine.providers.has(classified.provider)) {
      machine.providers.set(classified.provider, classified);
    }
  }

  const machines = [...machineMap.values()].map(m => {
    const providers = [...m.providers.values()].sort((a, b) => compareAgents(a.agent, b.agent));
    const usableProviders = providers.filter(p => p.usable);
    const unusableProviders = providers.filter(p => !p.usable);
    const freeSlots = m.maxSeats != null ? Math.max(0, m.maxSeats - (m.activeSeats ?? 0)) : null;
    const hasFreeSlots = freeSlots == null ? true : freeSlots > 0;
    return {
      id: m.id,
      isLocal: localSet.has(m.id.toLowerCase()),
      activeSeats: m.activeSeats ?? 0,
      maxSeats: m.maxSeats,
      freeSlots,
      hasFreeSlots,
      providers,
      usableProviders,
      unusableProviders,
    };
  });

  return { ok: true, machines };
}

function agentRank(agent) {
  const idx = AGENT_PRIORITY.indexOf(agent);
  return idx >= 0 ? idx : AGENT_PRIORITY.length;
}

function compareAgents(a, b) {
  return (agentRank(a) - agentRank(b)) || a.localeCompare(b);
}

function pickStartAgent(usableProviders) {
  const seatable = usableProviders.filter(p => !NON_SEAT_PROVIDERS.has(p.provider));
  const pool = seatable.length ? seatable : usableProviders;
  if (!pool.length) return "";
  const sorted = [...pool].sort((a, b) => (Number(a.low) - Number(b.low)) || compareAgents(a.agent, b.agent));
  return sorted[0].agent;
}

export function formatCapacityUnavailable(reason = "hub unreachable") {
  const why = shortError(reason) || "hub unreachable";
  return [`Capacity: unavailable (${why}) — run \`trantor capacity\` to inspect machines and quotas.`];
}

function formatSlotSummary(machine) {
  const parts = [];
  if (machine.isLocal) parts.push("this machine");
  if (machine.maxSeats != null) parts.push(`${machine.freeSlots}/${machine.maxSeats} free`);
  else parts.push(`${machine.activeSeats} ${machine.activeSeats === 1 ? "seat" : "seats"} online`);
  return parts.join(", ");
}

export function formatCapacityInventory(capacity, { v1 = null, localNames = [], nowMs, maxLines = MAX_INVENTORY_LINES } = {}) {
  const inv = extractMachineInventory(capacity, { v1, localNames, nowMs });
  if (!inv.ok) return formatCapacityUnavailable("hub unreachable");
  if (!inv.machines.length) {
    return ["Capacity (hub): no machines reported yet — run `trantor capacity` to inspect local providers."];
  }
  const available = inv.machines.filter(m => m.hasFreeSlots);
  const fullCount = inv.machines.length - available.length;
  if (!available.length) {
    return [`Capacity (hub): no machines with free seat slots (${fullCount} full) — run \`trantor capacity\`.`];
  }

  available.sort((a, b) => {
    const aHas = Number(a.usableProviders.length > 0);
    const bHas = Number(b.usableProviders.length > 0);
    if (bHas !== aHas) return bHas - aHas;
    if (a.isLocal !== b.isLocal) return a.isLocal ? -1 : 1;
    return a.id.localeCompare(b.id);
  });

  const cap = Math.max(2, Number(maxLines) || MAX_INVENTORY_LINES);
  const lines = ["Capacity (hub):"];
  const limit = available.length <= cap - 1 ? available.length : cap - 2;

  for (const m of available.slice(0, limit)) {
    const slots = formatSlotSummary(m);
    const visibleUsable = m.usableProviders.filter(p => !NON_SEAT_PROVIDERS.has(p.provider));
    const shown = visibleUsable.length ? visibleUsable : m.usableProviders;
    if (shown.length) {
      const provText = shown.map(p => `${p.agent} (${p.quotaLabel})`).join(", ");
      const agent = pickStartAgent(shown);
      const startCmd = m.isLocal ? `trantor up ${agent}` : `trantor up --machine ${m.id} ${agent}`;
      lines.push(`- ${m.id} (${slots}): ${provText} — \`${startCmd}\``);
    } else if (m.unusableProviders.length) {
      const why = m.unusableProviders.slice(0, 3).map(p => `${p.agent} ${p.state === "out_of_quota" ? "out of quota" : p.state === "signed_out" ? "signed out" : "unavailable"}`).join(", ");
      lines.push(`- ${m.id} (${slots}): no usable providers (${why})`);
    } else {
      const startCmd = m.isLocal ? "trantor up <agent>" : `trantor up --machine ${m.id} <agent>`;
      lines.push(`- ${m.id} (${slots}): providers unknown — \`${startCmd}\``);
    }
  }

  if (available.length > limit) {
    lines.push(`… and ${available.length - limit} more machine(s) — run \`trantor capacity\`.`);
  }
  return lines;
}

function hasOpencodeAuth(home, env, ocProviders, envKeys) {
  const files = [join(home, ".token-scrooge", ".env"), join(home, ".agent-bus", ".env")];
  const merged = resolveKeys(env, files);
  for (const key of envKeys) {
    if (asString(merged[key])?.trim()) return true;
  }
  const cfg = readJsonRecord(join(home, ".config", "opencode", "opencode.json"));
  const cfgProviders = asRecord(cfg?.provider);
  for (const name of ocProviders) {
    const apiKey = asString(asRecord(asRecord(cfgProviders?.[name])?.options)?.apiKey);
    if (!apiKey) continue;
    const m = /^\{env:([A-Z0-9_]+)\}$/.exec(apiKey);
    if (m) {
      if (asString(merged[m[1]])?.trim()) return true;
    } else {
      return true;
    }
  }
  const dataHome = asString(env?.XDG_DATA_HOME) || join(home, ".local", "share");
  const auth = readJsonRecord(join(dataHome, "opencode", "auth.json"));
  for (const name of ocProviders) {
    const entry = asRecord(auth?.[name]);
    if (asString(entry?.key)?.trim() || asString(entry?.access)?.trim() || asString(entry?.token)?.trim()) return true;
  }
  return false;
}

export function localAuthSignedIn(provider, { home = homedir(), env = process.env, platform = process.platform } = {}) {
  const canon = canonicalProvider(provider);
  if (canon === "kimi") return readKimiAuth(home).signedIn;
  if (canon === "codex") {
    if (asString(env?.OPENAI_API_KEY)?.trim()) return true;
    const codexDir = asString(env?.CODEX_HOME) || join(home, ".codex");
    const auth = readJsonRecord(join(codexDir, "auth.json"));
    return Boolean(asString(asRecord(auth?.tokens)?.access_token)?.trim() || asString(auth?.OPENAI_API_KEY)?.trim());
  }
  if (canon === "claude") {
    if (asString(env?.ANTHROPIC_API_KEY)?.trim() || asString(env?.ANTHROPIC_AUTH_TOKEN)?.trim()) return true;
    const dirs = [];
    const cfgDir = asString(env?.CLAUDE_CONFIG_DIR);
    if (cfgDir) dirs.push(isAbsolute(cfgDir) ? cfgDir : join(home, cfgDir));
    dirs.push(join(home, ".claude"));
    for (const dir of dirs) {
      const cred = readJsonRecord(join(dir, ".credentials.json"));
      if (asString(asRecord(cred?.claudeAiOauth)?.accessToken)?.trim()) return true;
    }
    if (platform === "darwin" && home === homedir() && env?.TRANTOR_NO_KEYCHAIN !== "1") return null;
    return false;
  }
  if (canon === "zai") return hasOpencodeAuth(home, env, ["zai-coding-plan", "zai"], ["ZAI_API_KEY", "GLM_API_KEY"]);
  if (canon === "deepseek") return hasOpencodeAuth(home, env, ["deepseek"], ["DEEPSEEK_API_KEY"]);
  if (canon === "openrouter") return hasOpencodeAuth(home, env, ["openrouter"], ["OPENROUTER_API_KEY"]);
  if (canon === "qwen") {
    if (hasOpencodeAuth(home, env, ["qwen"], ["QWEN_API_KEY"])) return true;
    return existsSync(join(home, ".qwen", "oauth_creds.json"));
  }
  return null;
}

export function localProviderIssue(spec, { capacity = null, v1 = null, localNames = [], home = homedir(), env = process.env, nowMs } = {}) {
  const provider = providerForSpec(spec);
  if (!provider) return null;
  const auth = localAuthSignedIn(provider, { home, env });
  const inv = capacity ? extractMachineInventory(capacity, { v1, localNames, nowMs }) : { ok: false, machines: [] };
  const localMachines = inv.ok ? inv.machines.filter(m => m.isLocal) : [];
  let snapEntry = null;
  for (const m of localMachines) {
    const found = m.providers.find(p => p.provider === provider);
    if (found) { snapEntry = found; break; }
  }
  if (auth === false) {
    return { spec, provider, state: "signed_out", detail: "" };
  }
  if (snapEntry?.state === "out_of_quota") {
    return { spec, provider, state: "out_of_quota", detail: snapEntry.detail || snapEntry.quotaLabel };
  }
  if (snapEntry?.state === "signed_out" && auth !== true) {
    return { spec, provider, state: "signed_out", detail: snapEntry.detail || "" };
  }
  return null;
}

export function findAlternativeMachines(capacity, spec, { exclude = [], v1 = null, nowMs } = {}) {
  const provider = providerForSpec(spec);
  if (!provider || !capacity) return [];
  const inv = extractMachineInventory(capacity, { v1, localNames: exclude, nowMs });
  if (!inv.ok) return [];
  const matches = [];
  for (const m of inv.machines) {
    if (m.isLocal || !m.hasFreeSlots) continue;
    const entry = m.usableProviders.find(p => p.provider === provider);
    if (!entry) continue;
    matches.push({
      machine: m.id,
      quota: entry.quotaLabel,
      low: entry.low,
      freeSlots: m.freeSlots,
      maxSeats: m.maxSeats,
      command: `trantor up --machine ${m.id} ${spec}`,
    });
  }
  matches.sort((a, b) => (Number(a.low) - Number(b.low)) || a.machine.localeCompare(b.machine));
  return matches;
}

export function formatAlternativeHint(issue, alternatives) {
  if (!issue || !Array.isArray(alternatives) || !alternatives.length) return "";
  const stateText = issue.state === "out_of_quota" ? "out of quota" : "signed out";
  const detail = issue.detail ? ` (${issue.detail})` : "";
  const where = alternatives.map(a => a.quota && a.quota !== "ok" ? `${a.machine} (${a.quota})` : a.machine).join(", ");
  return `[crew] ${issue.spec} is ${stateText} on this machine${detail}; usable on ${where} — run: ${alternatives[0].command}`;
}

function readIdentityForBus(busDir, name, useDefaultStore) {
  if (!name) return null;
  if (useDefaultStore) {
    try { return load(name); } catch { return null; }
  }
  const safe = String(name).replace(/\.{2,}/g, "_").replace(/[^A-Za-z0-9_.-]/g, "_");
  const parsed = readJsonRecord(join(busDir, "keys", `${safe}.json`));
  return asString(parsed?.pubkey) && asString(parsed?.privkey) ? parsed : null;
}

export async function fetchCapacitySnapshot({ hub = "", home = homedir(), env = process.env, project = "", timeoutMs = 2000 } = {}) {
  const targetHub = String(hub || "").trim().replace(/\/+$/, "");
  if (!targetHub) return null;
  const isDefaultHome = home === homedir();
  const busDir = resolveBusDir(home, env);
  const cfg = readJsonRecord(join(busDir, "config.json")) || {};
  const candidates = [asString(cfg.ownerIdentity) || "", asString(env?.RELAY_SESSION) || ""].filter(Boolean);
  const query = project ? `?project=${encodeURIComponent(project)}` : "";
  const url = `${targetHub}/capacity${query}`;
  const attempts = candidates.map(name => readIdentityForBus(busDir, name, isDefaultHome)).filter(Boolean);
  if (!attempts.length) attempts.push(null);
  for (const identity of attempts) {
    try {
      const response = await sfetchJson(url, { method: "GET", identity, signal: AbortSignal.timeout(timeoutMs) });
      if (response?.ok) return await response.json();
      if (response && response.status !== 401 && response.status !== 403) return null;
    } catch {
      return null;
    }
  }
  return null;
}
