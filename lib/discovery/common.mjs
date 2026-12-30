import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";
import { z } from "zod";
import { groupCommand } from "../group-command.mjs";

const execute = promisify(execFile);
export const modelId = z.string().trim().min(1).max(512).regex(/^\S+$/);
export const modelSchema = z.object({
  id: modelId.nullable(), aliases: z.array(modelId),
  state: z.enum(["listed", "entitled", "callable", "unknown"]),
  source: z.string().min(1), checkedAt: z.string().datetime(), reason: z.string().min(1),
});
export const resultSchema = z.object({ provider: modelId, models: z.array(modelSchema).min(1) });

export function result(provider, entries, source, ctx, state, reason) {
  if (!entries.length) return unknown(provider, source, ctx, "Source returned no models; availability is unknown");
  const models = new Map();
  for (const entry of entries) {
    const id = modelId.parse(entry.id);
    const aliases = [...new Set((entry.aliases || []).filter(alias => alias !== id).map(alias => modelId.parse(alias)))];
    const previous = models.get(id);
    models.set(id, { id, aliases: [...new Set([...(previous?.aliases || []), ...aliases])],
      state, source, checkedAt: new Date(ctx.now).toISOString(), reason });
  }
  return resultSchema.parse({ provider, models: [...models.values()] });
}

export function unknown(provider, source, ctx, reason) {
  return { provider, models: [{ id: null, aliases: [], state: "unknown", source,
    checkedAt: new Date(ctx.now).toISOString(), reason }] };
}

async function executeGroup(binary, args, options) {
  const response = await groupCommand(binary, args, options);
  if (response.error) throw response.error;
  if (response.status !== 0) throw new Error(`${binary} exited with ${response.status}`);
  return response;
}

// ctx.endGroup: for a CLI that starts helpers and leaves them behind.
export async function command(binary, args, ctx) {
  try {
    if (ctx.endGroup) return (await executeGroup(binary, args, { env: ctx.env, cwd: ctx.cwd,
      timeout: ctx.timeoutMs, maxBuffer: 8 * 1024 * 1024 })).stdout;
    const response = await execute(binary, args, { env: ctx.env, cwd: ctx.cwd,
      timeout: ctx.timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024, encoding: "utf8" });
    return response.stdout;
  } catch (error) {
    if (error.code === "ENOENT") throw new Error(`${binary} CLI is not installed`);
    throw new Error(`${binary} discovery command failed or timed out`);
  }
}

export async function readJson(path) {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw new Error("Discovery configuration is unreadable or malformed"); }
}

export async function getJson(url, headers, ctx) {
  let response;
  try { response = await ctx.fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(ctx.timeoutMs) }); }
  catch { throw new Error("Model-list request failed or timed out"); }
  if (!response.ok) throw new Error(`Model-list request returned HTTP ${response.status}`);
  try { return await response.json(); }
  catch { throw new Error("Model-list response was not JSON"); }
}
