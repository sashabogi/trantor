import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { resolveKeys } from "../provider-keys.mjs";
import { resolveSecrets } from "../secrets.mjs";
import { command, readJson, resultSchema, unknown } from "./common.mjs";
import * as opencode from "./opencode.mjs";
import * as codex from "./codex.mjs";
import * as kimi from "./kimi.mjs";
import * as claude from "./claude.mjs";
import * as agy from "./agy.mjs";
import * as gemini from "./gemini.mjs";
import * as qwen from "./qwen.mjs";

export const CACHE_TTL_MS = 5 * 60 * 1000;
const native = { codex, kimi, claude, gemini, qwen, agy };
const sources = { agy: "agy models", codex: "codex app-server model/list", kimi: "kimi provider list --json",
  claude: "https://api.anthropic.com/v1/models", gemini: "https://generativelanguage.googleapis.com/v1beta/models",
  qwen: "Qwen settings.json modelProviders" };
const cacheSchema = z.object({ version: z.literal(2), key: z.string(), rows: z.array(resultSchema) });

export function providerNames(roster) {
  return [...new Set([...Object.keys(native), ...Object.values(roster).map(seat => seat.providerOc || seat.provider || seat.cli)])];
}

async function cacheKey(roster, ctx) {
  const hash = createHash("sha256").update(JSON.stringify([roster, ctx.env, ctx.home, ctx.cwd]));
  const paths = [join(ctx.home, ".qwen", "settings.json"), join(ctx.cwd, ".qwen", "settings.json"),
    join(ctx.env.CODEX_HOME || join(ctx.home, ".codex"), "auth.json"),
    join(ctx.env.CODEX_HOME || join(ctx.home, ".codex"), "config.toml"),
    join(ctx.home, ".kimi-code", "config.toml"), join(ctx.home, ".kimi-code", "credentials", "kimi-code.json"),
    join(ctx.home, ".config", "opencode", "opencode.json"), join(ctx.cwd, "opencode.json"),
    join(ctx.home, ".local", "share", "opencode", "auth.json"),
    join(ctx.env.XDG_CONFIG_HOME || join(ctx.home, ".config"), "opencode", "opencode.jsonc"),
    join(ctx.cwd, "opencode.jsonc"), ctx.env.OPENCODE_CONFIG].filter(Boolean);
  for (const path of paths) {
    hash.update(path);
    try { hash.update(await readFile(path)); }
    catch { hash.update("unreadable"); }
  }
  return hash.digest("hex");
}

async function cached(path, key, providers, ctx) {
  try {
    const cache = cacheSchema.parse(await readJson(path));
    if (cache.key !== key || JSON.stringify(cache.rows.slice(0, providers.length).map(row => row.provider)) !== JSON.stringify(providers)) return null;
    if (cache.rows.some(row => row.models.some(model => {
      const age = ctx.now - Date.parse(model.checkedAt);
      return age < 0 || age >= ctx.ttlMs;
    }))) return null;
    return cache.rows;
  } catch { return null; }
}

async function saveCache(path, key, rows) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temporary, JSON.stringify({ version: 2, key, rows }), { mode: 0o600 });
    await rename(temporary, path);
  } catch { /* An unwritable cache must not hide a completed discovery. */ }
  finally { await rm(temporary, { force: true }).catch(() => {}); }
}

export async function discoverModels(roster, options = {}) {
  const home = options.home ?? homedir();
  const env = options.env ?? resolveKeys(process.env,
    [join(home, ".token-scrooge", ".env"), join(home, ".agent-bus", ".env")], options.home ? null : resolveSecrets());
  const ctx = { env, home, cwd: options.cwd ?? process.cwd(), now: options.now ?? Date.now(),
    timeoutMs: options.timeoutMs ?? 15000, ttlMs: options.ttlMs ?? CACHE_TTL_MS,
    command: options.command ?? command, readJson: options.readJson ?? readJson,
    fetch: options.fetch ?? globalThis.fetch, codexModels: options.codexModels ?? codex.listModels };
  const providers = providerNames(roster);
  const path = options.cachePath === false ? null : options.cachePath ??
    join(env.XDG_CACHE_HOME || join(home, ".cache"), "trantor", "model-discovery.json");
  const key = path ? await cacheKey(roster, ctx) : null;
  if (path && !options.refresh) {
    const rows = await cached(path, key, providers, ctx);
    if (rows) return rows;
  }
  let catalog = new Map();
  let catalogError;
  try { catalog = await opencode.discover(ctx); }
  catch (error) { catalogError = error; }
  const allProviders = [...new Set([...providers, ...catalog.keys()])];
  const rows = await Promise.all(allProviders.map(async provider => {
    const source = sources[provider] || opencode.source;
    try {
      const adapter = native[provider];
      if (adapter) return await adapter.discover(ctx);
      if (catalogError) throw catalogError;
      return catalog.get(provider) || unknown(provider, source, ctx,
        "Provider is absent from the OpenCode catalog; availability is unknown");
    } catch (error) {
      const reason = error instanceof z.ZodError || error instanceof SyntaxError
        ? "Discovery source returned malformed model data" : error.message;
      return unknown(provider, source, ctx, reason || "Discovery failed; availability is unknown");
    }
  }));
  if (path) await saveCache(path, key, rows);
  return rows;
}
