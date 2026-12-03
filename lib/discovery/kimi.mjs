import { z } from "zod";
import { modelId, result } from "./common.mjs";

const catalog = z.object({ models: z.record(z.string(), z.object({ model: modelId })) });
export async function discover(ctx) {
  const output = await ctx.command("kimi", ["provider", "list", "--json"], ctx);
  const data = catalog.parse(JSON.parse(output));
  return result("kimi", Object.entries(data.models).map(([alias, model]) => ({ id: model.model, aliases: [alias] })),
    "kimi provider list --json", ctx, "listed", "Effective Kimi model configuration; entitlement and inference have not been checked");
}
