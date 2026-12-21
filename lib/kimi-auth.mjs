import { existsSync, readFileSync } from "node:fs";
import { kimiCredentialPath } from "./kimi-credential-path.mjs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { asNumber, asRecord, asString } from "./decode.mjs";
import { load } from "./identity.mjs";
import { machineLabel } from "./machine-label.mjs";
import { resolveProject } from "./project.mjs";
import { sfetchJson } from "./signed-fetch.mjs";

export const KIMI_CREDENTIAL_ARTIFACT = "~/.kimi-code/credentials/kimi-code.json";
export const KIMI_LOGIN_CMD = "kimi login";
export const KIMI_CONFIG_ARTIFACT = "~/.kimi-code/config.toml";
// #17509 — Trantor reads the Kimi login, it never renews it: refresh tokens rotate, and a second
// refresher races Kimi Code's own and can get the operator's login rejected. An expired access token
// is Kimi's to refresh; until it does, the reading is stale and this line says why.
export const KIMI_TOKEN_EXPIRED_MESSAGE = "Kimi Code login token expired; open Kimi Code to refresh";
export const KIMI_HOST_UNKNOWN_MESSAGE = `Kimi host unknown: no KIMI_CODE_BASE_URL and ${KIMI_CONFIG_ARTIFACT} names no Kimi Code base_url — Trantor never picks a Kimi host on its own`;

export { kimiCredentialPath };

const artifactFor = path => path.endsWith("/kimi-code.json") ? KIMI_CREDENTIAL_ARTIFACT : `~/.kimi-code/credentials/${path.split("/").pop()}`;

function parseExpiresAt(raw) {
  const numeric = asNumber(raw);
  if (numeric != null) {
    if (!Number.isFinite(numeric) || numeric <= 0) return null;
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }
  const text = asString(raw);
  if (!text) return null;
  const fromText = Number(text);
  if (Number.isFinite(fromText) && fromText > 0) {
    return fromText < 1e12 ? fromText * 1000 : fromText;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/// The claims of a JWT access token, or null when the token is not one.
export function kimiTokenClaims(token) {
  const payload = String(token || "").split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return claims && typeof claims === "object" ? claims : null;
  } catch { return null; }
}

/// When the ACCESS token stops working, in epoch ms, or null when it does not say. The token's own
/// exp is what the API enforces; an expires_at beside it is the fallback.
export function kimiAccessTokenExpiry(credentials) {
  const exp = asNumber(kimiTokenClaims(credentials?.access_token)?.exp);
  if (exp != null && exp > 0) return exp < 1e12 ? exp * 1000 : exp;
  return parseExpiresAt(credentials?.expires_at);
}

export function readKimiAuth(home = homedir()) {
  const path = kimiCredentialPath(home);
  if (!existsSync(path)) {
    return {
      path, artifact: KIMI_CREDENTIAL_ARTIFACT, signedIn: false, present: false,
      mode: null, key: null, accessToken: "", refreshToken: "", expiresAt: null,
      credentials: null, state: "missing",
    };
  }
  let parsed = null;
  try { parsed = JSON.parse(readFileSync(path, "utf8")); } catch { parsed = null; }
  const data = asRecord(parsed);
  if (!data || Array.isArray(data)) {
    return {
      path, artifact: KIMI_CREDENTIAL_ARTIFACT, signedIn: false, present: false,
      mode: null, key: null, accessToken: "", refreshToken: "", expiresAt: null,
      credentials: null, state: "invalid",
    };
  }
  const accessToken = (asString(data.access_token) ?? "").trim();
  const refreshToken = (asString(data.refresh_token) ?? "").trim();
  const signedIn = Boolean(accessToken || refreshToken);
  // Trantor never refreshes (#17509), so an expired access token is expired for Trantor even when a
  // refresh token sits beside it — providerStatus and the quota probe both read this.
  const expiresAt = signedIn ? kimiAccessTokenExpiry(data) : null;
  return {
    path, artifact: artifactFor(path), signedIn, present: signedIn,
    mode: signedIn ? "oauth" : null, key: null, accessToken, refreshToken,
    expiresAt, credentials: data, state: signedIn ? "signed_in" : "empty",
  };
}

// The slice of TOML Kimi's config needs: table headers (quoted segments included) and `key = "string"`
// pairs. Numbers, booleans and arrays are skipped — nothing here reads them. No dependency: this
// file ships in the hook snapshot (#14754).
function tomlStringTables(text) {
  const tables = new Map();
  const headerKeys = (inner) => {
    const keys = [];
    let current = "";
    let quote = null;
    for (const ch of inner) {
      if (quote) {
        current += ch;
        if (ch === quote) { keys.push(current.slice(1, -1)); current = ""; quote = null; }
      } else if (ch === '"' || ch === "'") { quote = ch; current = ch; }
      else if (ch === ".") { if (current.trim()) keys.push(current.trim()); current = ""; }
      else current += ch;
    }
    if (current.trim()) keys.push(current.trim());
    return keys;
  };
  const stringValue = (raw) => {
    const rest = String(raw).trim();
    const quote = rest[0];
    if (quote !== '"' && quote !== "'") return null;
    let value = "";
    for (let i = 1; i < rest.length; i++) {
      const ch = rest[i];
      if (ch === "\\" && quote === '"') { value += ch + rest[++i]; continue; }
      if (ch === quote) {
        if (quote === "'") return value;
        try { return JSON.parse(`"${value}"`); } catch { return value; }
      }
      value += ch;
    }
    return null;
  };
  let path = [];
  let table = {};
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const header = /^\[\[?(.+?)\]\]?$/.exec(line);
    if (header) {
      path = headerKeys(header[1]);
      table = {};
      tables.set(JSON.stringify(path), table);
      continue;
    }
    const equals = line.indexOf("=");
    if (equals < 0) continue;
    const value = stringValue(line.slice(equals + 1));
    if (value == null) continue;
    table[line.slice(0, equals).trim().replace(/^"|"$/g, "")] = value;
  }
  return tables;
}

/// Kimi Code's managed provider as its own config.toml names it: the table whose type is "kimi"
/// (or whose name says so), with base_url and the oauth_host from the table or its .oauth sub-table.
export function kimiManagedProvider(configText) {
  const tables = tomlStringTables(configText);
  for (const [encoded, values] of tables) {
    const path = JSON.parse(encoded);
    if (path[0] !== "providers" || path.length !== 2) continue;
    if (String(values.type || "").toLowerCase() !== "kimi" && !/kimi/i.test(path[1])) continue;
    const oauth = tables.get(JSON.stringify([...path, "oauth"])) || {};
    return { name: path[1], base_url: values.base_url || null, oauth_host: values.oauth_host || oauth.oauth_host || null };
  }
  return null;
}

/// #17509 — the ONLY two places a Kimi API host may come from: an explicit KIMI_CODE_BASE_URL, then
/// Kimi Code's own config. No region table, no token-issuer guess, no default: an unresolved host
/// means the probe is skipped and says so.
export function readKimiHost(home = homedir(), env = process.env, configText = null) {
  const normalize = (value) => String(value ?? "").trim().replace(/\/+$/, "");
  const fromEnv = normalize(env?.KIMI_CODE_BASE_URL);
  if (/^https?:\/\//i.test(fromEnv)) return { baseUrl: fromEnv, oauthHost: null, source: "env" };
  let text = configText;
  if (text == null) {
    try { text = readFileSync(join(home, ".kimi-code", "config.toml"), "utf8"); } catch { text = ""; }
  }
  const managed = kimiManagedProvider(text);
  const baseUrl = normalize(managed?.base_url);
  if (!/^https?:\/\//i.test(baseUrl)) return { baseUrl: null, oauthHost: null, source: null };
  return { baseUrl, oauthHost: normalize(managed.oauth_host) || null, source: "config" };
}

export function kimiSignedOutMessage({ machines = [] } = {}) {
  const seen = new Set();
  const list = [];
  for (const raw of machines || []) {
    const name = String(raw || "").trim();
    const key = name.toLowerCase();
    if (!name || seen.has(key)) continue;
    seen.add(key);
    list.push(name);
  }
  if (list.length) {
    return `Kimi is signed out here (signed in on ${list.join(", ")}; start a seat there: trantor up --machine ${list[0]} kimi; no token in ${KIMI_CREDENTIAL_ARTIFACT}) — run: ${KIMI_LOGIN_CMD}`;
  }
  return `Kimi is signed out here; no other machine has reported Kimi signed in (no token in ${KIMI_CREDENTIAL_ARTIFACT}) — run: ${KIMI_LOGIN_CMD}`;
}

function hasQuotaDetails(entry) {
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

export function usableMachinesFromCapacity(capacity, provider, { exclude = [], classify = null, nowMs } = {}) {
  const target = String(provider || "").trim().toLowerCase();
  if (!target || !capacity) return [];
  const excluded = new Set((exclude || []).map(v => String(v || "").trim().toLowerCase()).filter(Boolean));
  const machineCaps = new Map();
  for (const m of Array.isArray(capacity?.machines) ? capacity.machines : []) {
    const id = String(m?.machine || m?.id || "").trim();
    const key = id.toLowerCase();
    if (!key) continue;
    const maxSeats = asNumber(m?.maxSeats);
    const active = asNumber(m?.activeSeats) ?? asNumber(m?.seatsOnline) ?? asNumber(m?.seats) ?? 0;
    const freeSlots = maxSeats != null && maxSeats > 0 ? Math.max(0, maxSeats - active) : null;
    machineCaps.set(key, { id, maxSeats: maxSeats != null && maxSeats > 0 ? maxSeats : null, freeSlots });
  }
  const topByMachine = new Map();
  const topProviders = Array.isArray(capacity?.budgets?.providers) ? capacity.budgets.providers : [];
  for (const entry of topProviders) {
    const key = String(entry?.machine || "").trim().toLowerCase();
    if (key && String(entry?.provider || "").trim().toLowerCase() === target) topByMachine.set(key, entry);
  }
  const byMachine = new Map();
  const snapshots = Array.isArray(capacity?.budgets?.snapshots) ? capacity.budgets.snapshots : [];
  for (const snap of snapshots) {
    const name = String(snap?.machine || "").trim();
    const key = name.toLowerCase();
    if (!key || excluded.has(key)) continue;
    const raw = (Array.isArray(snap?.providers) ? snap.providers : []).find(
      e => e && String(e.provider || "").trim().toLowerCase() === target,
    );
    if (!raw) continue;
    const enrich = !hasQuotaDetails(raw) ? topByMachine.get(key) : null;
    const merged = enrich ? { ...enrich, ...raw, ok: raw.ok } : raw;
    byMachine.set(key, { machine: machineCaps.get(key)?.id || name, entry: merged });
  }
  for (const [key, entry] of topByMachine) {
    if (excluded.has(key) || byMachine.has(key)) continue;
    byMachine.set(key, { machine: machineCaps.get(key)?.id || String(entry.machine).trim(), entry });
  }
  const evalEntry = classify || ((entry) => ({
    usable: entry?.ok === true && !(target === "kimi" && entry?.via === "KIMI_API_KEY"),
    low: entry?.low === true,
    quotaLabel: "ok",
  }));
  const matches = [];
  for (const [key, { machine, entry }] of byMachine) {
    const cap = machineCaps.get(key);
    if (cap && cap.freeSlots === 0) continue;
    const state = evalEntry(entry, { nowMs });
    if (!state?.usable) continue;
    matches.push({
      machine,
      entry,
      quota: state.quotaLabel || "ok",
      low: state.low === true,
      freeSlots: cap ? cap.freeSlots : null,
      maxSeats: cap ? cap.maxSeats : null,
    });
  }
  return matches.sort((a, b) => (Number(a.low) - Number(b.low)) || a.machine.localeCompare(b.machine));
}

export function kimiMachinesFromCapacity(capacity, { exclude = [] } = {}) {
  return usableMachinesFromCapacity(capacity, "kimi", { exclude })
    .map(row => row.machine)
    .sort((a, b) => a.localeCompare(b));
}

function readJsonRecord(filePath) {
  try {
    const parsed = asRecord(JSON.parse(readFileSync(filePath, "utf8")));
    return parsed && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function resolveBusDir(home, env, explicit = "") {
  if (explicit) return explicit;
  const envBus = asString(env?.AGENT_BUS_DIR);
  if (envBus && (home === homedir() || envBus.startsWith(home))) return envBus;
  return join(home, ".agent-bus");
}

export function localMachineIds({ home = homedir(), env = process.env, busDir = "", config = null, exclude = [] } = {}) {
  const isDefaultHome = home === homedir();
  const dir = resolveBusDir(home, env, busDir);
  const cfg = config || readJsonRecord(join(dir, "config.json"));
  const names = [];
  const seen = new Set();
  const add = (raw) => {
    const text = String(raw || "").trim();
    const key = text.toLowerCase();
    if (!text || seen.has(key)) return;
    seen.add(key);
    names.push(text);
  };
  for (const item of exclude || []) add(item);
  add(machineLabel(cfg));
  add(asString(cfg.machineLabel));
  add(asString(env?.RELAY_HOST_ID));
  try { add(readFileSync(join(dir, "machine-id"), "utf8").trim()); } catch {}
  if (isDefaultHome && !asString(env?.AGENT_BUS_DIR)) add(String(hostname() || "").split(".")[0]);
  return names;
}

function resolveCapacityHub({ hub, cfg, env, project }) {
  const direct = asString(hub) || asString(env?.CREW_HUB) || asString(env?.RELAY_URL);
  if (direct) return direct.replace(/\/+$/, "");
  const hubs = asRecord(cfg?.hubs);
  const hubMap = hubs && !Array.isArray(hubs) ? hubs : null;
  if (project && hubMap) {
    const pinned = asString(hubMap[project]);
    if (pinned) return pinned.replace(/\/+$/, "");
  }
  const globalUrl = asString(cfg?.url);
  if (globalUrl) return globalUrl.replace(/\/+$/, "");
  if (hubMap) {
    const counts = new Map();
    for (const raw of Object.values(hubMap)) {
      const value = asString(raw);
      if (value) counts.set(value, (counts.get(value) || 0) + 1);
    }
    const fleet = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (fleet) return fleet.replace(/\/+$/, "");
  }
  return "";
}

function readIdentityForBus(busDir, owner, useDefaultStore) {
  if (!owner) return null;
  if (useDefaultStore) {
    try { return load(owner); } catch { return null; }
  }
  const safe = String(owner).replace(/\.{2,}/g, "_").replace(/[^A-Za-z0-9_.-]/g, "_");
  const parsed = readJsonRecord(join(busDir, "keys", `${safe}.json`));
  return asString(parsed.pubkey) && asString(parsed.privkey) ? parsed : null;
}

export async function fetchHubCapacity({
  hub = "",
  home = homedir(),
  env = process.env,
  project = "",
  fetchCapacity = null,
  timeoutMs = 2000,
} = {}) {
  const isDefaultHome = home === homedir();
  const busDir = resolveBusDir(home, env);
  const cfg = readJsonRecord(join(busDir, "config.json"));
  const resolvedProject = project || (isDefaultHome ? resolveProject(process.cwd(), env) : "");
  const targetHub = resolveCapacityHub({ hub, cfg, env, project: resolvedProject });
  if (fetchCapacity) {
    try { return await fetchCapacity(targetHub); } catch { return null; }
  }
  if (!targetHub) return null;
  const candidates = [asString(cfg.ownerIdentity) || "", asString(env?.RELAY_SESSION) || ""].filter(Boolean);
  const attempts = candidates.map(name => readIdentityForBus(busDir, name, isDefaultHome)).filter(Boolean);
  if (!attempts.length) attempts.push(null);
  const query = resolvedProject ? `?project=${encodeURIComponent(resolvedProject)}` : "";
  for (const identity of attempts) {
    try {
      const response = await sfetchJson(`${targetHub}/capacity${query}`, {
        method: "GET",
        identity,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response?.ok) return await response.json();
      if (response && response.status !== 401 && response.status !== 403) return null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function fetchKimiSignedInMachines({
  hub = "",
  home = homedir(),
  env = process.env,
  project = "",
  exclude = [],
  fetchCapacity = null,
  timeoutMs = 2000,
} = {}) {
  const data = await fetchHubCapacity({ hub, home, env, project, fetchCapacity, timeoutMs });
  if (!data) return [];
  return kimiMachinesFromCapacity(data, { exclude: localMachineIds({ home, env, exclude }) });
}
