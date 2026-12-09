import { hostname } from "node:os";
import { resolve, join } from "node:path";
import { readClaude } from "./extensions/claude.mjs";
import { readCodex } from "./extensions/codex.mjs";
import { readKimi } from "./extensions/kimi.mjs";
import { readOpencode } from "./extensions/opencode.mjs";
import { present } from "./extensions/common.mjs";

export const harnesses = [
  { id: "claude", label: "Claude Code", directory: ".claude", read: readClaude },
  { id: "codex", label: "Codex", directory: ".codex", read: readCodex },
  { id: "kimi", label: "Kimi Code", directory: ".kimi", read: readKimi },
  { id: "opencode", label: "opencode", directory: ".config/opencode", read: readOpencode },
];

// All config reads are rooted in the supplied directories; CLI discovery and health live outside the readers.
export function readExtensions(home, project = null, options = {}) {
  const inventory = {
    schema: 1, machine: options.machine ?? hostname(), readAt: options.readAt ?? Date.now(),
    project: project ? resolve(project) : null, harnesses: [], mcp: [], skills: [], plugins: [], marketplaces: [], errors: [],
  };
  const ctx = { home: resolve(home), project: inventory.project, inventory };
  for (const harness of harnesses) {
    inventory.harnesses.push({ id: harness.id, label: harness.label,
      installed: present(join(ctx.home, harness.directory)) || !!options.cliPaths?.[harness.id], version: null });
    harness.read(ctx);
  }
  return inventory;
}

const cell = value => String(value ?? "—").replace(/[\x00-\x1f\x7f-\x9f]/g, " ");

export function formatExtensions(inventory) {
  const lines = ["HARNESS    INSTALLED  VERSION"];
  for (const row of inventory.harnesses) lines.push(`${row.label.padEnd(10)} ${row.installed ? "yes" : "no "}        ${cell(row.version)}`);
  lines.push("", "KIND         HARNESS   SCOPE     ENABLED  NAME");
  for (const [kind, rows] of [["MCP", inventory.mcp], ["Skill", inventory.skills], ["Plugin", inventory.plugins], ["Marketplace", inventory.marketplaces]]) {
    for (const row of rows) {
      const detail = kind === "MCP" ? `  ${cell(row.url || row.command)}  [${({ ok: "OK", failed: "Failed", "needs-auth": "Needs sign-in", unknown: "Not checked" })[row.health]}]`
        : kind === "Plugin" ? `@${cell(row.marketplace)}` : "";
      lines.push(`${kind.padEnd(12)} ${row.harness.padEnd(9)} ${cell(row.scope).padEnd(9)} ${row.enabled === false ? "no " : "yes"}      ${cell(row.name)}${detail}`);
    }
  }
  for (const row of inventory.errors) lines.push(`Error: ${cell(row.source)}: ${cell(row.message)}`);
  return lines.join("\n");
}
