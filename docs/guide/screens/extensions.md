# Extensions and tools

Extensions is the catalogue of add-ons for the app's editor and for your agents. Open it from the puzzle piece at the bottom of the rail, or from **Settings > Extensions and tools**.

![Extensions and tools](../img/extensions.jpg)

## Browsing

The left column has the categories:

- **Everything** and **Editor extensions**: the Open VSX registry, with its total count. Search with the box at the top and sort by **Relevant**, **Most installed**, **Recently updated** or **Verified publishers**. Each result shows the publisher (and whether it's verified), the version, installs, rating and a one line description. Click one to see its details on the right.
- **Agent tools (MCP)**, **Skills** and **Plugins**: what is installed for your agents on this machine, read by `trantor extensions` from each agent's own config (Claude Code, Codex, Kimi Code and opencode). The list is grouped by agent. Each row shows the name, its scope (user, project, local or plugin), **off** when the agent has it disabled, and a red dot when it has an error. Click a row to see the file it was read from (with **Reveal in Finder**), the command or URL an MCP server runs, the names of its environment keys (never their values), a skill's or plugin's description, and what a plugin provides. **Check health** on the MCP page asks Claude Code to test each server. A config file that can't be read shows as one line naming the file. If the installed CLI is too old to have `trantor extensions`, the page says which version to update to.
- **Model providers**: every provider in the bottom bar, with the same value. Click one to see its plan. Adding a provider from here isn't wired yet. Connect providers in [Settings > Accounts and providers](settings.md#accounts-and-providers) instead.

Each category shows its count. **Installed** lists the model providers, MCP servers and plugins by name, each with a health dot, and the number of skills.

## Installing

The **Install** buttons are there but greyed out today: installs open after the extension host work lands. The detail pane says the same and shows where per-seat installs will go.

When installs open, only you install. A seat that needs a tool can ask for it, and the request lands in your [Inbox](inbox.md).
