import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Codex's MCP env table overrides ambient runner variables and may pin another seat.
export function codexRelayFlags({ persona, session, project, hub }) {
  const env = { RELAY_AGENT: persona, RELAY_SESSION: session, RELAY_PROJECT: project, RELAY_URL: hub };
  return Object.entries(env).map(([key, value]) => {
    const setting = `mcp_servers.relay.env.${key}=${JSON.stringify(value)}`;
    return ` -c '${setting.replaceAll("'", "'\"'\"'")}'`;
  }).join("");
}

// #14889: a codex seat reads ~/.codex like the operator's own session. Every skill under ~/.codex/skills and
// ~/.agents/skills (17K chars), the recommended-plugins block and each non-relay MCP server ride the first
// call, so the seat drops them. TRANTOR_SEAT_PROFILE=operator restores the operator's view.
export function codexSeatProfileFlags({ env = process.env, configToml = readCodexConfig(env) } = {}) {
  if (env.TRANTOR_SEAT_PROFILE === "operator") return "";
  const settings = ["skills.include_instructions=false", "features.apps=false"];
  for (const name of codexMcpServers(configToml)) if (name !== "relay") settings.push(`mcp_servers.${name}.enabled=false`);
  return settings.map(s => ` -c '${s}'`).join("");
}

// MCP server names declared in a codex config.toml, bare or quoted. A name outside [A-Za-z0-9_-] would need
// TOML quoting inside a -c path, so it is skipped rather than guessed at.
export function codexMcpServers(configToml) {
  const names = new Set();
  for (const m of String(configToml || "").matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|([^\].\s]+))[\].]/gm)) {
    const name = m[1] ?? m[2];
    if (/^[A-Za-z0-9_-]+$/.test(name)) names.add(name);
  }
  return [...names];
}

function readCodexConfig(env) {
  try { return readFileSync(join(env.CODEX_HOME || join(homedir(), ".codex"), "config.toml"), "utf8"); } catch { return ""; }
}
