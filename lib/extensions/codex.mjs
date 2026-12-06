import { join } from "node:path";
import { parse } from "smol-toml";
import { read, servers, skills } from "./common.mjs";

export function readCodex(ctx) {
  const root = join(ctx.home, ".codex");
  const source = join(root, "config.toml");
  const config = read(ctx, source, parse, "TOML");
  servers(ctx, config?.mcp_servers, { harness: "codex", scope: "user", source });
  skills(ctx, join(root, "skills"), { harness: "codex", scope: "user" });
}
