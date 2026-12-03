import { z } from "zod";
import { getJson, modelId, result, unknown } from "./common.mjs";

const pageSchema = z.object({ data: z.array(z.object({ id: modelId })), has_more: z.boolean(), last_id: modelId.nullable().optional() });
export async function discover(ctx) {
  const source = "https://api.anthropic.com/v1/models";
  const key = ctx.env.ANTHROPIC_API_KEY;
  if (!key) return unknown("claude", source, ctx, "No ANTHROPIC_API_KEY; Claude Code OAuth subscription discovery is not available through this API source");
  if (ctx.env.ANTHROPIC_BASE_URL || ctx.env.CLAUDE_CODE_USE_BEDROCK === "1" || ctx.env.CLAUDE_CODE_USE_VERTEX === "1") {
    return unknown("claude", source, ctx, "Claude uses a custom API backend; the public Anthropic catalog would not describe that backend");
  }
  const entries = [];
  const seen = new Set();
  let cursor = null;
  for (let page = 0; page < 100; page++) {
    const url = new URL(source);
    url.searchParams.set("limit", "1000");
    if (cursor) url.searchParams.set("after_id", cursor);
    const data = pageSchema.parse(await getJson(url, { "x-api-key": key, "anthropic-version": "2023-06-01" }, ctx));
    entries.push(...data.data);
    if (!data.has_more) return result("claude", entries, source, ctx, "entitled", "Anthropic API lists models available to this API credential; Claude Code subscription, quota and inference remain unchecked");
    if (!data.last_id || seen.has(data.last_id)) throw new Error("Model-list pagination did not advance");
    cursor = data.last_id;
    seen.add(cursor);
  }
  throw new Error("Model-list pagination exceeded 100 pages");
}
