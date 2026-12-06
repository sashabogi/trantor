import { join } from "node:path";
import { read, servers } from "./common.mjs";

export function readOpencode(ctx) {
  const source = join(ctx.home, ".config", "opencode", "opencode.json");
  const config = read(ctx, source);
  servers(ctx, config?.mcp, { harness: "opencode", scope: "user", source });
}
