import { result } from "./common.mjs";

export const source = "opencode models --refresh";

export async function discover(ctx) {
  const output = await ctx.command("opencode", ["models", "--refresh"], ctx);
  const groups = new Map();
  for (const line of output.split(/\r?\n/)) {
    const id = line.trim();
    if (!/^[a-zA-Z0-9][^\s/]*\/[^\s]+$/.test(id)) continue;
    const separator = id.indexOf("/");
    const provider = id.slice(0, separator);
    if (!groups.has(provider)) groups.set(provider, []);
    groups.get(provider).push({ id, aliases: [id.slice(separator + 1)] });
  }
  return new Map([...groups].map(([provider, entries]) => [provider,
    result(provider, entries, source, ctx, "listed",
      "OpenCode catalog; account entitlement and inference have not been checked")]));
}
