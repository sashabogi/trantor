# Answer Claude Code questions from Chat (#17048)

**Proposal for operator review.** Give Chat first chance to answer a real `AskUserQuestion` in a local interactive session. Keep that invocation's synchronous `PreToolUse` hook open, send it the user's selection over a private connection, and let the hook return the answer to Claude Code. This removes both the picker read and the keystroke write from the successful path.

**The decision for the operator is whether Chat may delay the native picker.** Claude waits for this hook before it can show its own dialog. I recommend an opt-in trial when the matching Chat is active, with **Answer in Terminal** always available. Release immediately if Chat is unavailable or loses its binding. A picker already on screen has passed this interception point. There is no documented way in the interfaces below to attach a new answer hook to it.

## What already works

I examined Trantor `271a2857` on the Mac. The historical contract is absent at this base. I read it with `git show 3cf15688:docs/CONTRACT-ask.md` and checked today's implementation separately.

- [Hook registration](../../hooks/hooks.json) and [ask-sidecar.mjs](../../hooks/ask-sidecar.mjs) already publish the full ordered `tool_input.questions` at `PreToolUse`. Each question has text, a header, options with labels and descriptions, and a multi-select flag. The abbreviated `ask` covers only the first question. The atomic, mode-0600 `asks/<session_id>.json` includes project, cwd, session, tool use ID, kind and timestamps. Today the hook observes the ask and returns `{}`.
- [Claude's hook inputs](https://code.claude.com/docs/en/hooks#pretooluse-input) give the call ID at `PreToolUse`. [PermissionRequest](https://code.claude.com/docs/en/hooks#permissionrequest-input) carries input without that ID. The sidecar preserves the prior ID and sets `visible_ts`. It can also inherit the prior timestamp and visibility on replacement. Use a fresh invocation identity for every new call. [Notification](https://code.claude.com/docs/en/hooks#notification) may arrive seconds later or never, and its message cannot identify the complete offer.
- [asks.rs](../../desktop/src-tauri/src/asks.rs) watches and replays files as `orch-ask`. [Chat.tsx](../../desktop/src/features/chat/Chat.tsx) subscribes before `ask_watch`, renders the card and maps chips to picks. The [transcript parser](../../desktop/src-tauri/src/chat.rs) keeps #6094's tool blocks and results for history. An in-flight block can be late or absent, which motivated the #6533 sidecar. A matching result can retire a card. An unanswered transcript row alone grants no right to respond.
- Today's `useLiveAsk` checks the pane and uses visibility or a 1.5-second timer. On submit, `chat_prompt_answer` rechecks the binding and offer, then `check_visibility` reads recent or visible rows and identifies the picker and active tab before sending keys. This is where footer, wrapping and status changes matter. Keep the binding and offer checks.

## Which channel can answer

The [2.1.85 release notes](https://code.claude.com/docs/en/changelog) introduced answering this tool via `PreToolUse`. The [decision reference](https://code.claude.com/docs/en/hooks#pretooluse-decision-control) and [interaction example](https://code.claude.com/docs/en/hooks#tools-that-require-user-interaction) require both an allow decision and replacement input. The example discusses headless use. Verify the interactive build before enabling it. A background hook cannot supply this decision.

For an invocation whose only input is the question below, the waiting command exits zero with exactly this JSON on stdout after the user's click.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "allow",
    "updatedInput": {
      "questions": [{
        "header": "Output",
        "question": "Which file format?",
        "options": [
          {"label": "CSV", "description": "Table"},
          {"label": "JSON", "description": "Records"}
        ],
        "multiSelect": false
      }],
      "answers": {"Which file format?": "JSON"}
    }
  }
}
```

The hook copies **all of `tool_input`** and adds only `answers`. The hook's own stdout returns to that suspended call. No routing field goes in the answer map. Never emit a bare allow, a permission rule, or a decision for another tool.

| Candidate | Assessment |
| --- | --- |
| Claude messaging UDS | [postNudgeDetailed](../../bin/wake-nudge.mjs) sends an auth frame then a session-addressed user message. The socket closing verifies a write at most. I found no supported pending-tool reply in that protocol. A new user turn could leave the picker waiting. |
| [PermissionRequest decision](https://code.claude.com/docs/en/hooks#permissionrequest-decision-control) | Supports `decision.behavior = "allow"` with `decision.updatedInput` inside `hookSpecificOutput`. A synchronous response belongs to that callback, but its input lacks the tool ID and the event depends on reaching a prompt. Avoid pairing separate events by question text or racing two answering hooks. Keep this hook observational. |
| [Agent SDK](https://code.claude.com/docs/en/agent-sdk/user-input) and [channel permissions](https://code.claude.com/docs/en/channels-reference#permission-request-fields) | An SDK host can answer its own `canUseTool` callback. The existing terminal has no such callback for Chat to take over. Channel verdicts express allow or deny and cannot carry the answers map. |

## One invocation, one reply

1. **Admit only a live Chat.** Replace the existing ask-specific pre-hook entry with one synchronous owner. Check the exact built-in tool name, valid session and tool IDs, supported input and a negotiated desktop feature version. Exclude headless seats, subagents, history, unrelated permission dialogs, elicitation and `relay_ask`. Keep all other sidecar paths observational. A compatible desktop must confirm the enabled, active local Chat and its current project, machine, seat, worktree, session, pane and watch generation. Default to normal Claude behavior on a miss.
2. **Keep a direct return path.** The hook connects to a new desktop-owned Unix socket in a short, private per-user runtime directory. Use owner-only permissions, check ownership and peer identity, bound frame size and time, and keep the connection open for just this invocation. Never use the Claude wake token. Generate a fresh random request ID. Bind it to the session, tool use ID, original ordered input and connection. Keep authentication material and replies out of the sidecar, webview and logs. Assume the same trusted local account as the plugin. File possession alone cannot answer.
3. **Publish once.** After admission, atomically publish the usual sidecar with a fresh timestamp, request ID, protocol version and pending route. The hook confirms publication on the connection. Rust enables the existing card only when that record and the live waiting connection agree. Replay through `orch-ask` on mount and update it on disconnect. Distinguish hook readiness from picker visibility. Skip the timer, status-based dismissal, terminal preview and picker checks for this route. A sidecar replay after restart cannot resurrect a connection.
4. **Validate at submission.** Keep Chat's input queue and the Rust `live_chat_binding`, `ChatBinding::current` and full offer comparison. Recheck generation after any asynchronous lookup. Match request ID, session, tool, timestamp, project, kind and all questions and options. Under one per-session lock, claim the waiting connection once and send only the request identity and ordered `{picks, other}` entries. The hook compares them to its own snapshot and deadline. It alone constructs the decision. A changed offer, duplicate click or late reply cannot redirect to the next ask, even if its text is identical.
5. **Confirm completion.** Show “Sending” while claimed. A socket write or sidecar deletion alone proves no answer. Correlate successful `PostToolUse` and its response or the matching successful transcript result with the same session and tool ID. Verify the answer when available. Distinguish failure, cancellation and unknown delivery. Close only the matching record, invalidate on session or binding loss, and reap expired connections. Use compare-and-remove under the same serialization for writers and cleanup so a delayed close cannot erase a replacement.

Keep the [existing answer shape](../../desktop/src/features/chat/askPicks.ts). Require one nonempty entry per question, distinct in-range indices, and exactly one pick or nonblank Other for single choice. Build keys from exact question text and values from exact option labels. For multiple picks join labels in offered order with `, ` per the [tool schema](https://code.claude.com/docs/en/hooks#askuserquestion). Preserve plain custom text as data. Test mixed Other plus picks before enabling it. Route duplicate question keys, duplicate labels, unsupported previews or ambiguous multi-select separators to the native UI before admission. Never infer a default or submit a partial set.

## Handoff and failure behavior

Proposed trial timings are a 250 ms desktop handshake, up to 60 seconds for an accepted offer and a 75-second Claude command timeout. Measure and tune them in the drill. Today's ask pre-hook timeout is 10 seconds. Change only this registration, keep it synchronous, and return `{}` with exit zero ahead of the outer deadline on a voluntary release. [Hook timeouts](https://code.claude.com/docs/en/hooks#timeouts) discard late output.

| Event | User-visible result and action |
| --- | --- |
| Disabled, old plugin or desktop, cold Chat at arrival, unsupported shape, no handshake | Continue immediately to the native picker. Preserve sidecar discovery and cold replay. If the offer cannot be verified, show only Open Terminal. |
| Answer in Terminal, Chat leaves, disconnect or expiry before claim | Revoke the request first. The hook marks the matching record as released and exits without a decision. Wait for a fresh native offer and picker proof. Never forward a previous click. |
| Native route only | Allow an explicit fresh submission through the existing guarded screen path with the #17046 binding, status, picker, tab and replacement checks. On mismatch send zero bytes and offer Open Terminal. Never turn the 1.5-second timer into proof. |
| Escape, Stop, next prompt, tool failure, handoff or concurrent replacement | Withdraw the old request. Reject stale clients and invalidate their pending selections. The single-file sidecar can represent one offer per session. On overlap decline structured handling for the conflicting calls and let Claude arbitrate. Never join an ID-less event to an outstanding connection. |
| Reply may have left Chat but no matching success arrives | Show “Answer unconfirmed. Check Terminal.” Keep retries and automatic key fallback disabled. A later matching result may settle it. Never send the answer as chat prose. |

Guard every writer. In particular [remote.rs](../../desktop/src-tauri/src/remote.rs) currently turns phone replies into keys via `deliver_answer`. While a hook owns the offer, suppress key delivery and mark incompatible remote submissions unavailable or stale. Reject unversioned phone replies for that tool ID through handoff so a queued click cannot become keys later. Only add phone participation once it can claim the same request atomically. Log route, timings, opaque IDs and outcome only.

## Code Mode, Fable and Opus

[Code Mode](https://code.claude.com/docs/en/code-mode#requirements) lists Fable 5.2 and Opus 5.5 among supported models. Check actual session capability independently of model aliases or the [project launch toggle](../guide/code-mode.md). Use the same tool contract for ordinary Fable and Opus sessions. Prose questions remain normal conversation.

For a running script match the inner `AskUserQuestion`. Keep its opaque `repl_…` ID. The outer `REPL` ID, script output and eval ID cannot authorize an answer. The #15696 observations in `remote.rs` and [remote_tests.rs](../../desktop/src-tauri/src/remote_tests.rs) show why a working pane and missing question row must be allowed. Return to the waiting inner hook so the script receives the choice and continues. Check inner post-hook evidence and script continuation separately. If the inner hook is absent, use only the native fallback. Never parse script source for choices.

[Code Mode can refuse a call on pre-hook timeout](https://code.claude.com/docs/en/code-mode#tool-call-refused-by-a-hook), even later in the session. Set `onFailure: "continue"` only for this optional ask command on supported builds so an infrastructure timeout returns control to Claude's normal checks. Keep the earlier internal deadline. Never weaken a separate policy hook. If Claude refuses the call, report failure and do not assume a picker exists.

## Evidence and rollout gate

**Read-only on this Mac.** Darwin arm64, `/opt/homebrew/bin/claude --version` reported 2.1.341. Its `--help` scopes stream input and permission host options to print mode. A read-only string search of the installed Mach-O found `Hook satisfied user interaction for` followed by `via updatedInput`, plus input validation diagnostics. These corroborate the mechanism. They do not establish that an interactive call or nested script accepted a decision. I inspected the repository paths above without contacting a running session, reading its screen, installing hooks or running model calls.

**First implementation gate for the orchestrator.** Before building the desktop path, use an isolated interactive 2.1.341 session and a temporary exact-tool hook with a known fixture answer. Record redacted event order, IDs and result for an ordinary ask and an ask inside running code on both Fable and Opus. Require the intended choice to reach the caller exactly once, with no second prompt. Also return `{}` and verify native handoff. Keep unproven combinations disabled.

**Built-app drill.** Extend [askDrill.ts](../../desktop/src/features/chat/askDrill.ts) and its Rust probe. The current drill expects a visible picker. For the structured case change the status line and footer, fail on any answer-path screen read or PTY write, and assert one rendered offer, one claimed reply, the correct result, closure and continued execution. Include single, multiple, multi-select and Other answers. For nested calls use a script that returns a marker derived from the actual answer. Separately exercise cold replay, restart, timeout, loss after claim, duplicate clicks, a reordered replacement, same-text consecutive calls, stale phone input and a genuine legacy picker. Verify zero stray input on every rejection. Disable the opt-in to roll back after releasing unclaimed hooks.
