import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { kimiWireSessionId } from "./kimi-wire.mjs";

export const kimiHome = ctx => ctx.env?.TRANTOR_KIMI_HOME || ctx.env?.KIMI_CODE_HOME || join(ctx.home || homedir(), ".kimi-code");
const entries = path => { try { return readdirSync(path, { withFileTypes: true }); } catch { return []; } };

export function kimiSessions(ctx) {
  const root = join(kimiHome(ctx), "sessions");
  const found = [];
  for (const workspace of entries(root).filter(e => e.isDirectory())) {
    for (const session of entries(join(root, workspace.name)).filter(e => e.isDirectory())) {
      const directory = join(root, workspace.name, session.name);
      try {
        const state = JSON.parse(readFileSync(join(directory, "state.json"), "utf8"));
        const transcriptPath = join(directory, "agents/main/wire.jsonl");
        if (state.id !== session.name || !Number.isFinite(state.createdAt)
          || realpathSync(state.cwd) !== realpathSync(ctx.dir) || !existsSync(transcriptPath)) continue;
        found.push({ id: state.id, created: state.createdAt, transcriptPath: realpathSync(transcriptPath) });
      } catch { continue; }
    }
  }
  return found;
}

export function findKimiSession(ctx, { id = "", since = Infinity, excluded = [] } = {}) {
  const matches = kimiSessions(ctx).filter(s => id ? s.id === id : s.created >= since && !excluded.includes(s.id));
  return matches.length === 1 ? matches[0] : null;
}

export function validateKimiTranscript(ctx, id, path) {
  const session = findKimiSession(ctx, { id });
  if (kimiWireSessionId(path) !== id || !session || realpathSync(session.transcriptPath) !== realpathSync(path)) {
    throw new Error("Kimi transcript does not match this conversation and project");
  }
}

function mcpConfig(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

function relayConfig(ctx, identity) {
  let root = resolve(ctx.dir);
  while (!existsSync(join(root, ".git")) && dirname(root) !== root) root = dirname(root);
  const user = mcpConfig(join(kimiHome(ctx), "mcp.json"));
  // Project layers override the user layer in Kimi. Refuse an identity override we cannot overlay.
  for (const path of [join(root, ".mcp.json"), join(ctx.dir, ".kimi-code/mcp.json")]) {
    const relay = mcpConfig(path).mcpServers?.relay;
    if (relay) throw new Error("Move the Kimi relay MCP configuration to the user mcp.json before switching");
  }
  const relay = user.mcpServers?.relay;
  if (!relay?.command || relay.url) throw new Error("Configure a local Kimi relay MCP server before switching");
  return { ...user, mcpServers: { ...user.mcpServers, relay: { ...relay, env: { ...relay.env, ...identity } } } };
}

export function checkKimiRelay(ctx, identity) { relayConfig(ctx, identity); }

// Keep the operator's provider/region configuration and stores; overlay only relay identity.
export function kimiEnvironment(ctx, identity, binding) {
  const config = relayConfig(ctx, identity);
  const bus = ctx.env?.AGENT_BUS_DIR || ctx.env?.RELAY_DATA_DIR || join(ctx.home || homedir(), ".agent-bus");
  const parent = join(bus, "orchestrator-kimi");
  mkdirSync(parent, { recursive: true });
  mkdirSync(join(kimiHome(ctx), "sessions"), { recursive: true });
  const directory = mkdtempSync(join(parent, "launch-"));
  for (const entry of entries(kimiHome(ctx))) {
    if (entry.name !== "mcp.json") symlinkSync(join(kimiHome(ctx), entry.name), join(directory, entry.name));
  }
  writeFileSync(join(directory, "mcp.json"), JSON.stringify(config), { mode: 0o600 });
  return { directory, env: { ...ctx.env, ...identity, KIMI_CODE_HOME: directory, TRANTOR_KIMI_HOME: kimiHome(ctx), TRANTOR_ORCH_BINDING: binding } };
}
