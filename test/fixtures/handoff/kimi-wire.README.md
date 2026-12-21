# Current Kimi wire fixture

`kimi-wire.jsonl` contains selected rows captured from a local Kimi Code 2.7.2 session (wire protocol 1.5). It preserves the event envelopes, field shapes, main-agent identity, Bash call/result relationship, and public text part.

Text bodies, profile details, tool output, identifiers and model alias are placeholders. Times were replaced with ordered fixture times; the Bash command became `cat context.md`; working directories became `__PROJECT__`. No credentials, original prompts, reasoning bodies, session IDs or machine paths are retained.

The native location is `sessions/<workspace>/<session>/agents/main/wire.jsonl`. Its adjacent session `state.json` supplies the exact session ID and working directory. Tests create that state under their isolated repository output directory. This is distinct from the retained legacy Kimi `context.jsonl` format.
