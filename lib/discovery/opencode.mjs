import { result } from "./common.mjs";

export async function providers(ctx) {
  try {
    const output = await ctx.command("opencode", ["models", "--refresh"], ctx);
    return [...new Set(output.split(/\r?\n/).map(line => line.trim())
      .filter(line => /^[a-zA-Z0-9][^\s/]*\/[^\s]+$/.test(line)).map(line => line.split("/")[0]))];
  } catch { return []; }
}

export async function discover(provider, ctx) {
  const output = await ctx.command("opencode", ["models", provider, "--refresh"], ctx);
  const entries = output.split(/\r?\n/).map(line => line.trim())
    .filter(line => line.startsWith(`${provider}/`) && !/\s/.test(line))
    .map(id => ({ id, aliases: [id.slice(provider.length + 1)] }));
  return result(provider, entries, `opencode models ${provider} --refresh`, ctx, "listed",
    "OpenCode catalog; account entitlement and inference have not been checked");
}
