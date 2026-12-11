import { existsSync, readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { asNumber, asRecord, asString } from "./decode.mjs";
import { load } from "./identity.mjs";
import { machineLabel } from "./machine-label.mjs";
import { resolveProject } from "./project.mjs";
import { sfetchJson } from "./signed-fetch.mjs";

export const KIMI_CREDENTIAL_ARTIFACT = "~/.kimi-code/credentials/kimi-code.json";
export const KIMI_LOGIN_CMD = "kimi login";

export function kimiCredentialPath(home = homedir()) {
  return join(home, ".kimi-code", "credentials", "kimi-code.json");
}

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
  const expiresAt = signedIn && !refreshToken ? parseExpiresAt(data.expires_at) : null;
  return {
    path, artifact: KIMI_CREDENTIAL_ARTIFACT, signedIn, present: signedIn,
    mode: signedIn ? "oauth" : null, key: null, accessToken, refreshToken,
    expiresAt, credentials: data, state: signedIn ? "signed_in" : "empty",
  };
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
  const where = list.length ? `signed in on ${list.join(", ")}; ` : "";
  return `Kimi is signed out here (${where}no token in ${KIMI_CREDENTIAL_ARTIFACT}) — run: ${KIMI_LOGIN_CMD}`;
}

export function kimiMachinesFromCapacity(capacity, { exclude = [] } = {}) {
  const excluded = new Set((exclude || []).map(v => String(v || "").trim().toLowerCase()).filter(Boolean));
  const found = new Map();
  const add = (machine) => {
    const name = String(machine || "").trim();
    const key = name.toLowerCase();
    if (name && !excluded.has(key) && !found.has(key)) found.set(key, name);
  };
  const isKimiOAuth = (entry) => (
    entry
    && String(entry.provider || "").toLowerCase() === "kimi"
    && entry.ok === true
    && entry.via !== "KIMI_API_KEY"
  );
  const snapshots = Array.isArray(capacity?.budgets?.snapshots) ? capacity.budgets.snapshots : [];
  for (const snap of snapshots) {
    if (Array.isArray(snap?.providers) && snap.providers.some(isKimiOAuth)) add(snap.machine);
  }
  const providers = Array.isArray(capacity?.budgets?.providers) ? capacity.budgets.providers : [];
  for (const entry of providers) {
    if (isKimiOAuth(entry)) add(entry.machine);
  }
  return [...found.values()].sort((a, b) => a.localeCompare(b));
}

function readJsonRecord(filePath) {
  try {
    const parsed = asRecord(JSON.parse(readFileSync(filePath, "utf8")));
    return parsed && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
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

export async function fetchKimiSignedInMachines({
  hub = "",
  home = homedir(),
  env = process.env,
  project = "",
  exclude = [],
  fetchCapacity = null,
  timeoutMs = 2000,
} = {}) {
  const isDefaultHome = home === homedir();
  const busDir = isDefaultHome && asString(env?.AGENT_BUS_DIR) ? env.AGENT_BUS_DIR : join(home, ".agent-bus");
  const cfg = readJsonRecord(join(busDir, "config.json"));
  const resolvedProject = project || (isDefaultHome ? resolveProject(process.cwd(), env) : "");
  const targetHub = resolveCapacityHub({ hub, cfg, env, project: resolvedProject });
  if (!targetHub) return [];

  let machineId = "";
  try { machineId = readFileSync(join(busDir, "machine-id"), "utf8").trim(); } catch {}
  const localExclude = [
    ...(exclude || []),
    machineLabel(cfg),
    asString(env?.RELAY_HOST_ID) ?? "",
    machineId,
    isDefaultHome ? String(hostname() || "").split(".")[0] : "",
  ];

  try {
    if (fetchCapacity) {
      const data = await fetchCapacity(targetHub);
      return kimiMachinesFromCapacity(data, { exclude: localExclude });
    }
    const owner = asString(cfg.ownerIdentity) ?? "";
    const identity = readIdentityForBus(busDir, owner, isDefaultHome);
    const response = await sfetchJson(`${targetHub}/capacity`, {
      method: "GET",
      identity,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response?.ok) return [];
    const data = await response.json();
    return kimiMachinesFromCapacity(data, { exclude: localExclude });
  } catch {
    return [];
  }
}
