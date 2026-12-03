import { z } from "zod";
import { getJson, modelId, result, unknown } from "./common.mjs";

const pageSchema = z.object({ models: z.array(z.object({ name: modelId,
  supportedGenerationMethods: z.array(z.string()).optional() })), nextPageToken: z.string().optional() });
export async function discover(ctx) {
  const source = "https://generativelanguage.googleapis.com/v1beta/models";
  const key = ctx.env.GEMINI_API_KEY || ctx.env.GOOGLE_API_KEY;
  if (!key) return unknown("gemini", source, ctx, "No GEMINI_API_KEY or GOOGLE_API_KEY; Gemini CLI OAuth/Vertex model discovery has no configured API source");
  if (ctx.env.GOOGLE_GENAI_USE_VERTEXAI === "true") return unknown("gemini", source, ctx, "Vertex is selected; the Gemini Developer API catalog would not describe that backend");
  const entries = [];
  const seen = new Set();
  let cursor = null;
  for (let page = 0; page < 100; page++) {
    const url = new URL(source);
    url.searchParams.set("pageSize", "1000");
    if (cursor) url.searchParams.set("pageToken", cursor);
    const data = pageSchema.parse(await getJson(url, { "x-goog-api-key": key }, ctx));
    entries.push(...data.models.filter(model => model.supportedGenerationMethods?.includes("generateContent"))
      .map(model => ({ id: model.name.replace(/^models\//, ""), aliases: [model.name] })));
    if (!data.nextPageToken) return result("gemini", entries, source, ctx, "listed", "Gemini API generation catalog; CLI subscription entitlement and inference have not been checked");
    if (seen.has(data.nextPageToken)) throw new Error("Model-list pagination did not advance");
    cursor = data.nextPageToken;
    seen.add(cursor);
  }
  throw new Error("Model-list pagination exceeded 100 pages");
}
