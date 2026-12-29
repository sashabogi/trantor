Real `agy usage --json` output from agy **1.6.5**, supplied by the orchestrator for card #18804 round 2 after the operator signed in on 2026-12-29. The supplied capture abbreviates response text and descriptions with `...`; those placeholders are retained. Its `usage: {...zeros...}` is expanded using the documented token-counter keys. Group names, bucket IDs, windows, fractions and reset timestamps are unchanged. No account identity or plan appears in the capture.

The same recording reports `agy login --status` → `Signed in (Google OAuth).`, exit 0. The recorded model-list format starts with `Fetching available models...`, followed by tab-separated ID and name, for example `gemini-4-neon-high<TAB>Gemini Neon (High)`.

Tests that mutate this fixture are synthetic edge cases, not additional live captures.
