import { join } from "node:path";
import { existsSync } from "node:fs";
import { z } from "zod";
import { absolute, entries, read, record, safeUrl, servers, skills, string } from "./common.mjs";

function marketplaceSource(value) {
  const source = record(value);
  if (source.source === "github" && string(source.repo)) return `github:${source.repo.split(/[?#]/)[0]}`;
  if (string(source.url)) return safeUrl(source.url);
  if (string(source.path)) return source.path;
  return safeUrl(value);
}

function marketplaces(ctx, root) {
  const data = read(ctx, join(root, "plugins", "known_marketplaces.json"));
  for (const [name, raw] of Object.entries(record(data))) {
    const item = record(raw);
    ctx.inventory.marketplaces.push({ name, harness: "claude", source: marketplaceSource(item.source), lastUpdated: string(item.lastUpdated) });
  }
}

function plugin(ctx, key, install, enabled) {
  const rawPath = string(install.installPath);
  if (!rawPath) return;
  const installPath = absolute(ctx.home, rawPath);
  const at = key.lastIndexOf("@");
  const name = at < 0 ? key : key.slice(0, at);
  const marketplace = at < 0 ? null : key.slice(at + 1);
  const manifestPath = join(installPath, ".claude-plugin", "plugin.json");
  const manifest = read(ctx, manifestPath);
  const meta = { harness: "claude", scope: "plugin", plugin: key, enabled };
  servers(ctx, manifest?.mcpServers, { ...meta, source: manifestPath });
  const mcpPath = join(installPath, ".mcp.json");
  const mcp = read(ctx, mcpPath);
  servers(ctx, mcp?.mcpServers || mcp, { ...meta, source: mcpPath });
  const count = skills(ctx, join(installPath, "skills"), meta);
  const markdownCount = folder => entries(ctx, join(installPath, folder)).filter(entry => entry.isFile() && entry.name.endsWith(".md")).length;
  ctx.inventory.plugins.push({
    id: `claude:plugin:${key}`, name, marketplace, harness: "claude", version: string(install.version),
    enabled, scope: string(install.scope) || "user", description: string(manifest?.description), installPath,
    installedAt: string(install.installedAt), lastUpdated: string(install.lastUpdated),
    provides: { skills: count, commands: markdownCount("commands"), agents: markdownCount("agents"),
      hooks: existsSync(join(installPath, "hooks", "hooks.json")) || !!manifest?.hooks,
      mcp: ctx.inventory.mcp.filter(row => row.plugin === key).length },
  });
}

function plugins(ctx, root) {
  const settings = read(ctx, join(root, "settings.json"));
  const enabled = record(settings?.enabledPlugins);
  const installed = read(ctx, join(root, "plugins", "installed_plugins.json"));
  for (const [key, raw] of Object.entries(record(installed?.plugins))) {
    const installs = z.array(z.record(z.string(), z.unknown())).safeParse(raw).data || [];
    for (const install of installs) {
      if (install.scope === "project" || install.scope === "local") {
        if (!ctx.project || !string(install.projectPath) || absolute(ctx.home, install.projectPath) !== ctx.project) continue;
      }
      plugin(ctx, key, install, enabled[key] !== false);
    }
  }
}

export function readClaude(ctx) {
  const root = join(ctx.home, ".claude");
  const source = join(ctx.home, ".claude.json");
  const config = read(ctx, source);
  servers(ctx, config?.mcpServers, { harness: "claude", scope: "user", source });
  skills(ctx, join(root, "skills"), { harness: "claude", scope: "user" });
  if (ctx.project) {
    const local = record(record(config?.projects)[ctx.project]);
    servers(ctx, local.mcpServers, { harness: "claude", scope: "local", source });
    const projectSource = join(ctx.project, ".mcp.json");
    const project = read(ctx, projectSource);
    servers(ctx, project?.mcpServers, { harness: "claude", scope: "project", source: projectSource });
    skills(ctx, join(ctx.project, ".claude", "skills"), { harness: "claude", scope: "project" });
  }
  plugins(ctx, root);
  marketplaces(ctx, root);
}
