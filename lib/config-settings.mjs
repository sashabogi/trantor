import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, renameSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { busDir, isProjectId, writeConfigPublic } from "./project.mjs";
import { CONFIG_SCHEMA, configMetadata, resolveConfigSetting, validateConfigValue } from "./config-schema.mjs";
import { handoffProbesPath, readHandoffProbes } from "../hooks/lib/handoff-facts.mjs";
import { parseDenyList } from "../bin/leak-guard.mjs";

const record = z.record(z.string(), z.unknown());
const configPath = () => join(busDir(), "config.json");

function readOptional(path, fallback) {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return fallback; throw error; }
}

// Fail closed on corrupt configuration: a Settings edit must never erase unrelated preferences.
function readSettings() {
  const raw = readOptional(configPath(), "{}");
  const parsed = record.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error("config.json must contain an object");
  return parsed.data;
}

function atPath(config, parts) {
  let value = config;
  for (const part of parts) {
    const parsed = record.safeParse(value);
    if (!parsed.success || !Object.hasOwn(parsed.data, part)) return undefined;
    value = parsed.data[part];
  }
  return value;
}

function entry(config, key) {
  const row = resolveConfigSetting(key);
  const stored = atPath(config, row.parts);
  return { ...configMetadata(row), value: stored === undefined ? row.default : stored, configured: stored !== undefined };
}

export const configGet = key => entry(readSettings(), key);

function editConfig(key, value, unset) {
  const row = resolveConfigSetting(key);
  const next = unset ? undefined : validateConfigValue(key, value);
  const config = readSettings();
  let parent = config;
  for (const part of row.parts.slice(0, -1)) {
    if (unset && !Object.hasOwn(parent, part)) return entry(config, key);
    if (!Object.hasOwn(parent, part)) parent[part] = {};
    const parsed = record.safeParse(parent[part]);
    if (!parsed.success) throw new Error(`Cannot edit ${key}: parent ${part} is not an object`);
    parent[part] = parsed.data;
    parent = parent[part];
  }
  const leaf = row.parts.at(-1);
  if (unset) delete parent[leaf];
  else parent[leaf] = next;
  writeConfigPublic(config);
  return entry(config, key);
}

export const configSet = (key, value) => editConfig(key, value, false);
export const configUnset = key => editConfig(key, undefined, true);

function seatEnvFiles() {
  const path = join(busDir(), "seat-env");
  try {
    return readdirSync(path, { withFileTypes: true }).filter(file => file.isFile() && file.name.endsWith(".env"))
      .map(file => ({ name: file.name, path: join(path, file.name) })).sort((a, b) => a.name.localeCompare(b.name));
  } catch (error) { if (error.code === "ENOENT") return []; throw error; }
}

const LIMITS = {
  TRANTOR_CARD_TOKEN_BUDGET: 1000000, TRANTOR_CARD_CONTEXT_CAP: 120000,
  TRANTOR_CARD_CAP_MIN_STEPS: 5, TRANTOR_CARD_CAP_MAX_HANDOFFS: 3,
  TRANTOR_TURN_MAX_MS: 1200000, TRANTOR_TURN_CEILING_MS: 3600000, TRANTOR_TURN_WATCHDOG_MS: 600000,
};

export function configList() {
  const config = readSettings();
  const keys = new Set(CONFIG_SCHEMA.filter(row => !row.key.includes("<")).map(row => row.key));
  for (const row of CONFIG_SCHEMA.filter(row => row.key.includes("<"))) {
    const token = row.key.includes("<project>") ? "<project>" : "<currency>";
    const prefix = row.key.split(token)[0].split(".").filter(Boolean);
    const parsed = record.safeParse(atPath(config, prefix));
    if (!parsed.success) continue;
    for (const name of Object.keys(parsed.data)) {
      const key = row.key.replace(token, name);
      try { resolveConfigSetting(key); keys.add(key); } catch { /* Unknown legacy keys remain on disk, outside the editable schema. */ }
    }
  }
  return { path: configPath(), settings: [...keys].map(key => entry(config, key)), schema: CONFIG_SCHEMA.map(configMetadata),
    seatEnvFiles: seatEnvFiles(), runnerLimits: Object.entries(LIMITS).map(([name, fallback]) => ({
      name, default: fallback, value: process.env[name] ?? fallback, source: process.env[name] === undefined ? "default" : "process env",
    })) };
}

const denyPath = () => join(busDir(), "leak-deny.txt");
const denyId = value => createHash("sha256").update(value).digest("hex");
const denyLines = () => readOptional(denyPath(), "").split(/\r?\n/);
const active = line => line.trim() && !line.trim().startsWith("#");

function denyEntries(lines, reveal) {
  return [...new Set(lines.filter(active).map(line => line.trim()))].map(value => {
    const characters = [...value];
    const row = { id: denyId(value), masked: `${characters[0]}*** (${characters.length} chars)` };
    if (reveal) row.value = value;
    return row;
  });
}

export function denyList(reveal = false) {
  const entries = denyEntries(denyLines(), reveal);
  return { path: denyPath(), count: entries.length, entries };
}

function writeDeny(lines) {
  mkdirSync(busDir(), { recursive: true });
  const path = denyPath();
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, lines.join("\n").replace(/\n*$/, "\n"), { mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function denyAdd(value) {
  const candidate = z.string().trim().min(1).safeParse(value);
  if (!candidate.success || /[\r\n\0]/.test(candidate.data) || candidate.data.startsWith("#")) throw new Error("Use one nonempty deny entry, not a comment");
  if (parseDenyList(candidate.data).some(row => row.invalid)) throw new Error("Invalid deny regular expression");
  const lines = denyLines();
  if (!lines.some(line => line.trim() === candidate.data)) writeDeny([...lines, candidate.data]);
  return denyList();
}

export function denyRemove(id) {
  const lines = denyLines();
  if (!lines.some(line => active(line) && denyId(line.trim()) === id)) throw new Error("Deny entry not found; refresh the list");
  writeDeny(lines.filter(line => !active(line) || denyId(line.trim()) !== id));
  return denyList();
}

export function configProbes(project) {
  if (!isProjectId(project)) throw new Error("Invalid project ID");
  return { project, path: handoffProbesPath(project), probes: readHandoffProbes(project) };
}
