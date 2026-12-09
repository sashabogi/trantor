import { readFileSync, readdirSync, lstatSync, realpathSync, statSync } from "node:fs";
import { resolve, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

const dictionary = z.record(z.string(), z.unknown());
export const record = value => dictionary.safeParse(value).data || {};
export const string = value => z.string().safeParse(value).data ?? null;
export const strings = value => z.array(z.string()).safeParse(value).data || [];

export function error(ctx, source, message) {
  if (!ctx.inventory.errors.some(row => row.source === source)) ctx.inventory.errors.push({ source, message });
}

export function read(ctx, source, parser = JSON.parse, label = "JSON") {
  let content;
  try { content = readFileSync(source, "utf8"); }
  catch (cause) {
    if (cause.code !== "ENOENT" && cause.code !== "ENOTDIR") error(ctx, source, "Unable to read file");
    return null;
  }
  try { return dictionary.parse(parser(content)); }
  catch { error(ctx, source, `${label} parse error`); return null; }
}

export function entries(ctx, path) {
  try { return readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
  catch (cause) {
    if (cause.code !== "ENOENT" && cause.code !== "ENOTDIR") error(ctx, path, "Unable to read directory");
    return [];
  }
}

export function present(path) {
  try { return statSync(path).isDirectory(); }
  catch { return false; }
}

export function absolute(home, path, base = home) {
  return path.startsWith("~/") ? resolve(home, path.slice(2)) : resolve(base, path);
}

export function safeUrl(value) {
  if (!string(value)) return null;
  try {
    const url = new URL(value);
    if (!["http:", "https:", "ws:", "wss:"].includes(url.protocol)) return null;
    return `${url.protocol}//${url.host}${url.pathname}`;
  } catch { return null; }
}

function safeArgs(args) {
  const result = [];
  let omitNext = false;
  for (const arg of strings(args)) {
    if (omitNext) { omitNext = false; continue; }
    if (/^--?[\w-]*(?:token|api[-_]?key|secret|password|authorization|credential|oauth|headers?)[\w-]*(?:=|$)/i.test(arg)) {
      result.push(arg.split("=")[0]);
      omitNext = !arg.includes("=");
    } else result.push(safeUrl(arg) || arg);
  }
  return result;
}

function extensionId(kind, name, meta) {
  return `${meta.harness}:${kind}:${meta.scope}:${meta.plugin ? `${meta.plugin}/` : ""}${name}`;
}

export function servers(ctx, definitions, meta) {
  for (const [name, raw] of Object.entries(record(definitions))) {
    const config = record(raw);
    const command = strings(config.command);
    const url = safeUrl(config.url);
    const transport = config.type === "sse" || config.transport === "sse" ? "sse"
      : url || config.type === "http" || config.type === "remote" ? "http" : "stdio";
    const keys = [config.env, config.environment, config.headers, config.oauth]
      .flatMap(block => Object.keys(record(block)));
    const row = {
      id: extensionId("mcp", name, meta),
      name, harness: meta.harness, scope: meta.scope, plugin: meta.plugin || null,
      transport, command: command[0] || string(config.command),
      args: safeArgs(command.length ? command.slice(1) : config.args), url,
      envKeys: [...new Set(keys)].sort(), enabled: meta.enabled !== false && config.enabled !== false && config.disabled !== true,
      health: "unknown", source: meta.source,
    };
    const existing = ctx.inventory.mcp.findIndex(item => item.id === row.id && item.plugin === row.plugin);
    if (existing < 0) ctx.inventory.mcp.push(row);
    else ctx.inventory.mcp[existing] = row;
  }
}

export function skills(ctx, directory, meta) {
  let count = 0;
  for (const entry of entries(ctx, directory)) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const dir = join(directory, entry.name);
    const source = join(dir, "SKILL.md");
    let content, linkedFrom = null;
    try {
      content = readFileSync(source, "utf8");
      if (lstatSync(dir).isSymbolicLink()) linkedFrom = realpathSync(dir);
    } catch (cause) {
      if (cause.code !== "ENOENT" && cause.code !== "ENOTDIR") error(ctx, source, "Unable to read skill");
      continue;
    }
    let description = null;
    const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
    if (frontmatter) {
      try { description = string(record(parseYaml(frontmatter[1])).description)?.slice(0, 300) || null; }
      catch { error(ctx, source, "YAML parse error"); }
    }
    ctx.inventory.skills.push({
      id: extensionId("skill", entry.name, meta),
      name: entry.name, harness: meta.harness, scope: meta.scope, plugin: meta.plugin || null,
      description, path: source, linkedFrom, enabled: meta.enabled !== false,
    });
    count++;
  }
  return count;
}
