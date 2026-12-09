import { dirname, join, resolve } from "node:path";

// #14889: a seat reads project settings only, plus the trantor plugin and the relay MCP (named so tool
// names stay mcp__plugin_trantor_relay__*). Under $HOME the walk-up loads ~/.claude/CLAUDE.md as an
// ancestor's project memory, so ancestor CLAUDE.md files and auto-memory are switched off too.
export function claudeSeatProfileFlags({ root, dir, env = process.env }) {
  if (env.TRANTOR_SEAT_PROFILE === "operator") return "";
  const mcp = { mcpServers: { plugin_trantor_relay: { command: "node", args: [join(root, "mcp.mjs")] } } };
  const settings = { autoMemoryEnabled: false, claudeMdExcludes: ancestorMemoryFiles(dir) };
  return ` --setting-sources project --plugin-dir ${quote(root)} --strict-mcp-config --mcp-config ${quote(JSON.stringify(mcp))}`
    + ` --settings ${quote(JSON.stringify(settings))} --disable-slash-commands`;
}

export function ancestorMemoryFiles(dir) {
  const files = [];
  if (!dir) return files;
  let at = resolve(dir);
  for (let up = dirname(at); up !== at; at = up, up = dirname(at)) {
    files.push(join(up, "CLAUDE.md"), join(up, "CLAUDE.local.md"), join(up, ".claude", "CLAUDE.md"));
  }
  return files;
}

function quote(value) {
  return `'${String(value).replaceAll("'", "'\"'\"'")}'`;
}
