# Contract: the Extensions inventory

What is installed for the operator's agents, read from each harness's own config on one machine.
Producer: `trantor extensions` (lib/extensions.mjs). Consumers: the desktop Extensions screen
(through the Rust `trantor_cli` bridge) and any agent that asks. Card #14820.

## Rules

1. **Read only, never throws.** A missing file is "not installed", not an error. A file that exists
   but fails to parse adds one `errors[]` row naming the file, and the rest of the inventory still
   prints. Exit code 0 whenever JSON was printed.
2. **No secret values, ever.** MCP `env`, `environment`, `headers` and any oauth block are emitted as
   key NAMES only (`envKeys: ["API_KEY"]`). URLs keep scheme, host and path; query strings are
   dropped. A test asserts a planted secret value never appears in the output.
3. **Paths are absolute.** `source` is the file the entry was read from, so the operator can open it.
4. **Stable, unique ids.** `id` is `<harness>:<kind>:<scope>:<name>` (plugins use `claude:plugin:<name>@<marketplace>`),
   so the app can key rows and later target actions. A plugin-scoped MCP server or skill includes its
   plugin, `claude:mcp:plugin:<name@marketplace>/<server>`, because several plugins can declare the
   same server name (the synced legal, engineering and marketing plugins each ship `slack`). No two
   rows in one output share an id; a test asserts it.
5. **Health is opt-in.** `--health` runs the harness's own check (`claude mcp list`) with a 20 s cap
   and fills `health`; without it `health` is `"unknown"`. The default run touches no network.

## Command

```
trantor extensions [--json] [--project <dir>] [--health]
```

Without `--json` it prints a short human table. `--project` adds project-scoped entries for that
checkout (default: the current directory's git root, if any).

## Output (`--json`), schema 1

```jsonc
{
  "schema": 1,
  "machine": "MacBook-Pro-M1",
  "readAt": 1796526000000,
  "project": "/Users/x/development/trantor",          // or null
  "harnesses": [
    { "id": "claude", "label": "Claude Code", "installed": true, "version": "2.1.301" },
    { "id": "codex", "label": "Codex", "installed": true, "version": null },
    { "id": "kimi", "label": "Kimi Code", "installed": true, "version": null },
    { "id": "opencode", "label": "opencode", "installed": true, "version": null }
  ],
  "mcp": [{
    "id": "claude:mcp:user:mobbin", "name": "mobbin", "harness": "claude",
    "scope": "user",                 // user | project | local | plugin
    "plugin": null,                  // "context7@claude-plugins-official" when scope = plugin
    "transport": "http",             // stdio | http | sse
    "command": null, "args": [],     // stdio: command and args (args kept; they are not secrets by convention, but drop any arg after a --token/--api-key style flag)
    "url": "https://api.mobbin.com/mcp",
    "envKeys": [],
    "enabled": true,                 // false when the harness marks it disabled (opencode enabled:false, a disabled plugin)
    "health": "unknown",             // ok | failed | needs-auth | unknown
    "source": "/Users/x/.claude.json"
  }],
  "skills": [{
    "id": "claude:skill:user:grilling", "name": "grilling", "harness": "claude",
    "scope": "user",                 // user | project | plugin
    "plugin": null,
    "description": "Grill the user relentlessly about a plan...",   // SKILL.md frontmatter, first 300 chars
    "path": "/Users/x/.claude/skills/grilling/SKILL.md",
    "linkedFrom": null               // the symlink target dir when the skill dir is a symlink
  }],
  "plugins": [{
    "id": "claude:plugin:context7@claude-plugins-official", "name": "context7",
    "marketplace": "claude-plugins-official", "harness": "claude",
    "version": "27d2b86d72da", "enabled": true, "scope": "user",
    "description": "...",            // .claude-plugin/plugin.json description
    "installPath": "/Users/x/.claude/plugins/cache/...",
    "installedAt": "2025-12-25T20:22:38.807Z", "lastUpdated": "...",
    "provides": { "skills": 0, "commands": 0, "agents": 0, "hooks": false, "mcp": 1 }
  }],
  "marketplaces": [{ "name": "claude-plugins-official", "harness": "claude", "source": "github:anthropics/claude-plugins-official", "lastUpdated": "..." }],
  "errors": [{ "source": "/Users/x/.codex/config.toml", "message": "TOML parse error at line 3" }]
}
```

## Where each harness keeps it

| Harness | MCP servers | Skills | Plugins |
|---|---|---|---|
| Claude Code | `~/.claude.json` `mcpServers` (scope user) and `projects[<dir>].mcpServers` (scope local); `<project>/.mcp.json` `mcpServers` (scope project); each enabled plugin's `<installPath>/.mcp.json` (top-level map, or under `mcpServers`) and `plugin.json` `mcpServers` (scope plugin) | `~/.claude/skills/*/SKILL.md`; `<project>/.claude/skills/*/SKILL.md`; `<installPath>/skills/*/SKILL.md` of each plugin | `~/.claude/plugins/installed_plugins.json` (v2: `plugins["name@mkt"][]` with scope, installPath, version, installedAt, lastUpdated); enabled state from `~/.claude/settings.json` `enabledPlugins["name@mkt"]` (missing = enabled); marketplaces from `known_marketplaces.json` |
| Codex | `~/.codex/config.toml` `[mcp_servers.<name>]` (command, args, env, url) | `~/.codex/skills/*/SKILL.md` | none |
| Kimi Code | `~/.kimi/mcp.json` `mcpServers` | `~/.kimi/skills/*/SKILL.md` if present | none |
| opencode | `~/.config/opencode/opencode.json` `mcp.<name>` (type local/remote, command array, url, enabled, environment) | none | none |

**Account-synced (Claude Code).** Plugins and skills the operator's claude.ai account delivers are
installed too and must be listed, with `scope: "synced"`:
- plugins: `~/.claude/plugins/synced/<bucket>/<id>/.claude-plugin/plugin.json` (name, version,
  description), marketplace from the sibling `<id>.meta.json` `marketplace_name`; their skills,
  commands, agents and MCP servers count in `provides` and appear as rows like any plugin's
  (`plugin: "<name>@<marketplace>"`). id: `claude:plugin:<name>@<marketplace>`; enabled unless
  settings.json `enabledPlugins` says false.
- skills: `~/.claude/skills/synced/<bucket>/<skill>/SKILL.md`, scope `synced`. A directory without
  SKILL.md (like `synced/` itself) is never a skill.

`harnesses[].installed` is true when the CLI is on PATH or its config dir exists; `version` comes
from `<cli> --version` only under `--health`.

## Actions (phase 2, not in schema 1)

`trantor extensions plugin enable|disable <name@marketplace>` and
`trantor extensions mcp remove <name> --harness claude --scope user|project|local` wrap the
harness's own CLI (`claude plugin enable|disable`, `claude mcp remove`) and print the new inventory
row. The app calls them only on an explicit operator click.
