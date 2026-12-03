import { join } from "node:path";
import { z } from "zod";
import { modelId, result, unknown } from "./common.mjs";

const settings = z.object({ modelProviders: z.record(z.string(), z.array(z.object({ id: modelId }))).optional() });
export async function discover(ctx) {
  const userPath = join(ctx.home, ".qwen", "settings.json");
  const projectPath = join(ctx.cwd, ".qwen", "settings.json");
  const user = settings.parse(await ctx.readJson(userPath) || {});
  const project = settings.parse(await ctx.readJson(projectPath) || {});
  const configured = project.modelProviders ?? user.modelProviders;
  const source = project.modelProviders ? projectPath : userPath;
  if (!configured) return unknown("qwen", source, ctx, "No configured Qwen modelProviders; the subscription /model picker has no verified unattended discovery source");
  return result("qwen", Object.values(configured).flat().map(model => ({ id: model.id })), source, ctx, "listed",
    "Effective Qwen modelProviders configuration; subscription entitlement and inference have not been checked");
}
