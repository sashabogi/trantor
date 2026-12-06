import { join } from "node:path";
import { read, servers, skills } from "./common.mjs";

export function readKimi(ctx) {
  const root = join(ctx.home, ".kimi");
  const source = join(root, "mcp.json");
  const config = read(ctx, source);
  servers(ctx, config?.mcpServers, { harness: "kimi", scope: "user", source });
  skills(ctx, join(root, "skills"), { harness: "kimi", scope: "user" });
}
