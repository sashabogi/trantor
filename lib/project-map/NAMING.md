# Project map naming

`nameProject({ root, project, groups, links, previous, previousHashes,
stateFile, agent, runCall, onProgress, env })` returns file and part names,
a project summary, validated flows, missing explanations, and usage totals when the CLI reports them.
The engine owns scanning, links, storage and approval. It must pass the scan's
links and the previous scan's hashes, use the returned summary and flows, and append missing.

Files are read inside the project root and masked before selecting source lines.
Each worksheet includes the head, exports and comments, then as much remaining
body as fits in 6,000 characters. Batches stay within a part, with at most 10
files and 40,000 characters (about 25,000 input tokens including CLI context). Parts are described in a second pass from
file descriptions, including child parts. Missing or malformed items are retried
once. State records source fingerprints and pending changes; a failed or agent-free
update cannot accidentally mark an old description as current.

The project summary uses the part descriptions, the first 60 README lines and the
package description. It gives two plain sentences about the product and its users.
Unknown purpose or audience is reported in missing, with the project's own description
shown instead. Its cache changes when this evidence changes, including README-only
edits; no-agent updates retain a matching summary or use the same honest fallback.

The agent runs in a fresh home and working directory with login stores linked,
not copied. Claude runs in safe mode without tools; Codex uses a read-only sandbox,
ignores user configuration and project instructions, and disables shell tools;
Kimi uses an empty tool list and a minimal model/login-reference configuration.
No repository tools, hooks or MCP settings are loaded. Each call has a five-minute
timeout and output limit; at most two calls run concurrently. Rate limits pause all workers, publish the retry
time in progress, and retry the refused batch up to five times, respecting Retry-After.
A timed-out batch is split in half before it is tried again.
Continued refusal keeps the work pending for the next update. A quota/login
failure stops further calls in that run. Temporary homes are removed afterwards.

`chooseNamer({ settings, withAgent, project, env })` reads the same `/capacity`
ledger and budget classification as `trantor capacity`. Auto chooses the greatest
remaining percentage among usable, non-low plans with fresh readings. Unknown,
stale or local-only readings produce no automatic choice. Explicit choices keep
the selected agent. The engine must still obtain the operator's approval.

`estimateNaming({ root, project, groups, links, agent, plan })` counts the actual
source worksheets, expected answers, the second pass, project summary and flow worksheet,
including CLI context overhead. Retries are additional. The flow worksheet includes
masked excerpts around calls between parts, starting from request and command files;
these excerpts and the surrounding map facts share a bounded prompt. Imports alone
are not treated as proof of execution order. Two real Claude checks
on invented repositories measured the file/part stages before the project-summary
call was added (the current estimate includes that extra call):

| Files | Calls | Estimated tokens | Measured input + output | Error |
| ---: | ---: | ---: | ---: | ---: |
| 3 | 3 | 4,548 | 4,945 | 8% low |
| 18 | 3 | 8,994 | 10,645 | 16% low |

Claude counts include cache reads and cache creation. Codex JSONL reports usage;
Kimi's print response does not report it, so its usage totals remain null when unreported. Kimi overhead is provisional. Tests use the observed Claude
`result`, Codex `item.completed`, and Kimi `role: assistant` response forms.
