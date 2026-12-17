# Answer Claude Code questions from Chat (#17048)

Design in progress for review against Trantor `271a2857` and Claude Code 2.1.341. No runtime changes.

## Findings

- Chat already receives the live offer through `hooks/ask-sidecar.mjs` and `orch-ask`. The fragile step is `chat_prompt_answer` in `desktop/src-tauri/src/asks.rs`, where `check_visibility` recognizes the picker before sending keys. The historical ask contract is available via `git show 3cf15688:docs/CONTRACT-ask.md`.
- The [Claude Code hooks reference](https://code.claude.com/docs/en/hooks#tools-that-require-user-interaction) describes answering a pending `AskUserQuestion` during synchronous `PreToolUse` with `permissionDecision` set to `allow` and the original questions plus `answers` in `updatedInput`. This keeps the response tied to the invocation whose hook is waiting. An interactive drill is still needed.
- The wake socket in `bin/wake-nudge.mjs` sends a user message to a session. Its write has no pending tool identifier or answer receipt. Keep it out of answer delivery.
