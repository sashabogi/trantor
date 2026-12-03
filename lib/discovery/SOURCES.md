# Model discovery sources (#14652)

Research checked 2026-12-03. Discovery does not send inference prompts.

| Adapter | Source | Evidence and limits |
| --- | --- | --- |
| OpenCode providers | One `opencode models --refresh` catalog, grouped by provider | Installed CLI help documents refresh from models.dev. Catalog membership is `listed`, not proof of a paid entitlement. Provider-qualified IDs are preserved. https://opencode.ai/docs/models/ |
| Codex | `codex app-server`, initialize/initialized, paginated `model/list` | Official protocol returns picker models; the CLI may use its own cached catalog. Return `listed`, not inferred callability. https://developers.openai.com/codex/app-server/ |
| Kimi | `kimi provider list --json` | Official command returns the effective providers/models tables, including managed models and user aliases. Configured membership is `listed`, not an entitlement check. Older CLIs without this command yield `unknown`. https://moonshotai.github.io/kimi-code/en/reference/kimi-command.html#kimi-provider-list |
| Claude | authenticated `GET https://api.anthropic.com/v1/models` | API documents models available for use and pagination with `has_more`/`last_id`. `entitled` refers to the API credential only; does not establish Claude Code subscription access or remaining quota. OAuth-only Claude Code yields `unknown`. https://platform.claude.com/docs/en/api/models/list |
| Gemini | authenticated `GET https://generativelanguage.googleapis.com/v1beta/models` | Lists API catalog with `nextPageToken`; retain `generateContent` models as `listed`. Does not prove Google CLI/OAuth subscription entitlement. https://ai.google.dev/api/models |
| Qwen | effective user/project `.qwen/settings.json` `modelProviders` | Official configuration is a declared catalog (`listed`), with project replacement semantics. The subscription picker is interactive `/model`; no verified unattended subscription discovery source is wired, so OAuth-only discovery is `unknown`. https://qwenlm.github.io/qwen-code-docs/en/users/configuration/model-providers/ |

`listed` means a source names the model. `entitled` requires an authenticated source explicitly documenting account availability. `callable` is reserved for an actual successful inference check; this read-only slice never emits it. `unknown` always includes a reason and never means zero models, zero quota, or unlimited usage. When no model ID is known, the unknown row has `id: null` (not a fabricated model name).

A five-minute Trantor cache retains original `checkedAt` values. `--refresh` bypasses it. Upstream CLI catalogs can have their own caches; the source and reason describe that boundary. Credentials, raw command errors, and API bodies are never persisted or printed.

OpenCode enumeration adds providers available to the CLI even when absent from Trantor's roster. API keys use the existing Trantor key-file/secret-store resolution. The cache fingerprint includes credentials and configuration as a SHA-256 digest, without writing their contents.

## Mac drill follow-up (#14652)

The original implementation discarded models from the initial OpenCode catalog and concurrently spawned another refresh for each discovered/configured provider, each with a 15-second timeout. The Mac drill reported successful initial enumeration but failed provider refreshes. Linux probes confirm that the initial command already supplies provider-qualified DeepSeek and Zai models. Consume that catalog once, preserving its errors for configured providers; this removes redundant child processes and simultaneous refreshes without inventing availability for missing providers.

Gemini's [Model resource](https://aistudio.google.com/api-reference/models) does not require `supportedGenerationMethods`. The current schema requires it on every entry, so an entry without it rejects the entire catalog. Skip entries without explicit `generateContent` support while retaining validation for malformed field types. The Linux seat has no Gemini key; the Mac response shape and final live drill require Mac verification.

The fix uses cache format 2 so old per-provider failures are not reused. Regression coverage runs a real fixture CLI that rejects every invocation after the first, and verifies all ten providers from the initial catalog still list models. A mixed Gemini page with omitted methods retains valid generation models through pagination; invalid method types still reject the response. Local live `trantor models --all --json --no-cache` lists DeepSeek 2 and Zai 3, including `glm-5.4`.

## Legacy CLI regression follow-up (#14652)

At b936b10b, `node test/providers/test-unpriced-routing.mjs` fails because plain `trantor models qwen` selects native Qwen discovery instead of the original OpenCode provider catalog. Comparing bin/models.mjs with 9a2e2bd7 also shows the lost no-argument summary, unpriced labels, 60-model display cap, and precise missing/stale score warning. Restore the original text summary/detail path while retaining explicit `--all` and JSON discovery. Regression tests will exercise the real CLI with isolated OpenCode and Scrooge fixtures.
