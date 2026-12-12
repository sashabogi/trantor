# Code mode

Code mode changes how an agent calls tools. Instead of making one tool call per model round trip — call a tool, wait for the result, call the next tool — the model writes and executes a short script (such as JavaScript in a sandboxed REPL tool) that invokes tools, filters or combines their outputs, and returns a single result in one turn.

Trantor supports Code Mode across the harnesses that expose it, with two platform additions:

- Core relay tools (`relay_inbox`, `relay_board`, `relay_peers`, `relay_task_move`, and `relay_send`) return typed structured data alongside their prose output, so scripts can chain relay calls without parsing text.
- The desktop Workspace chat column folds Code Mode REPL runs into readable steps (showing what each script did, its command output, and what it returned), and interactive questions asked inside a Code Mode session relay cleanly to the phone companion.

## Harness support

| Harness | Status | How it is enabled | Scope |
| --- | --- | --- | --- |
| **Codex** (crew seats) | **On by default** | Automatic from OpenAI model metadata | All Codex seat tools; no Trantor setting needed |
| **Claude Code** (orchestrator) | **Experimental, opt-in per project** | Add the project ID to `codeModeProjects` in `~/.agent-bus/config.json` (or toggle in **Settings > Agents and harnesses**) | Interactive terminal sessions only (`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`) |
| **Claude Code** (crew seats) | **Not supported** | — | Claude seats run headless (`claude -p`), and Claude Code's Code Mode is interactive-only |
| **opencode 1.19.6** (GLM, DeepSeek, OpenRouter, BYOM seats) | **Experimental, opt-in per seat** | Set `OPENCODE_EXPERIMENTAL_CODE_MODE=1` in `~/.agent-bus/seat-env/<seat>.env` | Wraps **MCP tools only** (does not wrap opencode's built-in file, search, or shell tools) |
| **Kimi / DeepSeek Harness (`dsh`)** | **Not applicable** | — | No Code Mode toggle in Trantor |

## Enabling Code Mode for a Claude orchestrator

List the project ID in `codeModeProjects` so `trantor open` exports `CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1` on both launch and resume:

```bash
trantor config set codeModeProjects '["my-project"]'
```

You can also toggle projects in **Settings > Agents and harnesses > Code mode**.

Changes take effect the next time the orchestrator starts or hands off. To turn Code Mode off, remove the project from `codeModeProjects` and hand off or restart the orchestrator.

## Trying Code Mode on an opencode seat

Starting with `opencode` 1.19.6, Code Mode is gated behind `OPENCODE_EXPERIMENTAL_CODE_MODE`. Because it is experimental and wraps only MCP tools, Trantor leaves it off by default.

To test it on a single seat without changing the rest of your crew, add one line to that seat's per-seat env file:

```bash
# ~/.agent-bus/seat-env/glm-7.env
OPENCODE_EXPERIMENTAL_CODE_MODE=1
```

Restart that seat (`trantor down glm-7` then `trantor up glm`) for the env file to apply. Remove the line and restart to turn it off.

## The 2026-12-11 GLM / opencode trial

On 2026-12-11, a side-by-side trial evaluated `opencode` 1.19.6 with and without `OPENCODE_EXPERIMENTAL_CODE_MODE` on GLM crew seats.

**Result:** upgrading to the newer `opencode` build — **not** enabling Code Mode — was what made GLM seats faster. Because `opencode`'s Code Mode wraps MCP tools only, and coding seats spend most of a turn on built-in file reads, edits, searches, and shell commands rather than long MCP tool chains, turning `OPENCODE_EXPERIMENTAL_CODE_MODE` on did not produce the speedup.

**Recommendation:**

- Keep `opencode` updated (check installed versions against Trantor's verified range in **Settings > Agents and harnesses**).
- Leave `OPENCODE_EXPERIMENTAL_CODE_MODE` off for ordinary GLM and DeepSeek seats unless you are specifically testing MCP-heavy workflows on one seat via `seat-env`.
- Use `codeModeProjects` selectively for interactive Claude orchestrators, where multi-step board, bus, and inspection workflows benefit from scripted tool calls.
- Let Codex seats keep their default OpenAI model-metadata behavior.
