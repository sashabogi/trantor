# Extensions and tools

Extensions is the catalogue of add-ons for the app's editor and for your agents. Open it from the puzzle piece at the bottom of the rail, or from **Settings > Extensions and tools**.

![Extensions, the Plugins page with a plugin open and Disable waiting for confirmation](../img/extensions.jpg)

## Browsing

The left column has the categories, each with its count:

- **Everything** and **Editor extensions**: the Open VSX registry, with its total count. Search with the box at the top and sort by **Relevant**, **Most installed**, **Recently updated** or **Verified publishers**. Each result shows the publisher (and whether it's verified), the version, installs, rating and a one line description. Click one to see its details on the right.
- **Agent tools (MCP)**, **Skills** and **Plugins**: what is installed for your agents on this machine, read by `trantor extensions` from each agent's own config (Claude Code, Codex, Kimi Code and opencode). The header names the machine, for example "66 MCP servers on MacBook-Pro-M1.local". The list is grouped by agent, with a count per group. Each row shows the name, its scope (user, project, local, plugin or synced), **off** when the agent has it disabled, and a red dot when it has an error. An MCP server that comes from a plugin names the plugin after a dot, like `slack · engineering`.
- **Model providers**: every provider in the bottom bar, with the same value. Click one to see its plan. Adding a provider from here isn't wired yet. Connect providers in [Settings > Accounts and providers](settings.md#accounts-and-providers) instead.

Under the categories, **Installed** is a compact summary: each model provider with a health dot, then one line each for Agent tools (MCP), Skills and Plugins with their counts. Click a line to open that page. When something is failing, the **Installed** heading says how many. At the bottom, a note reminds you that only you install.

## The detail pane

![Extensions, an MCP server open in the detail pane](../img/extensions-mcp.jpg)

Click a row to open it on the right. You see its name and description, then:

- **Source**: the file it was read from, with **Reveal in Finder**.
- **Facts**: the agent, scope, and for an MCP server its transport, the command or URL it runs, the names of its environment keys (never their values), whether it's enabled and its health. A plugin shows its marketplace, version, whether it's enabled, what it provides (skills, commands, agents, MCP servers, hooks) and when it was updated.

**Check health** on the MCP page asks Claude Code to test each server, and the Health fact then shows the result. A config file that can't be read shows as one line naming the file. If the installed CLI is too old to have `trantor extensions`, the page says which version to update to.

## Changing what is installed

The actions work on Claude Code's own config. They sit at the top of the detail pane:

- **Disable** or **Enable** on a plugin. Disable asks first: the pane reads "Disable context7?" with **Confirm disable** and **Cancel** (Esc also cancels). Enable runs straight away.
- **Remove** on an MCP server with user, project or local scope. It asks the same way, with **Confirm remove**.
- **Add MCP server** at the top of the MCP page opens a form: **Name**, **Scope** (User for all projects, Project for the shared configuration, Local for this project only), and **Connection**. A Command connection takes the command (`npx` or an executable path) and its arguments, one per line. A URL connection takes the URL and the transport, HTTP or SSE. **Add server** stays greyed until the name and connection are filled in, and Project or Local scope needs a local project open.

A line in the pane reports how the action went, and the list reads the config again.

Rows that the app can't change say how to change them instead. An MCP server that comes from a plugin says "Manage this server through its plugin." An MCP server of another agent (Codex, Kimi Code or opencode) names the file to edit. Skills have no actions.

## Installing editor extensions

The **Install** buttons on Open VSX results are there but greyed out today: installs open after the extension host work lands. The detail pane says the same and shows where per-seat installs will go.

Only you install. A seat that needs a tool can ask for it, and the request lands in your [Inbox](inbox.md).
