# Project map naming

`nameProject({ root, project, groups, links, previous, previousHashes,
stateFile, agent, runCall, onProgress, env })` returns file and part names,
a project summary, validated flows, missing explanations, and usage totals when the CLI reports them.
The engine owns scanning, links, storage and approval. It must pass the scan's
links and the previous scan's hashes, use the returned summary and flows, and append missing.

Files are read inside the project root. Code, README and docs are masked before selecting source lines; data/configuration sends only types, counts and recognised structural names. Unknown keys are omitted because they may identify people or records. Of a SKILL.md only the name and description from its head are sent, nothing below. Other text sends filename/length only; a part of nothing but such notes says so itself ("24 notes. Their contents aren't sent.") and no agent is asked, malformed data filename only. This applies to flow evidence too; an input-policy revision invalidates older derived descriptions before any prompt. Only package.json name and description are allowed as product identity alongside README; other package values stay private.
Each worksheet includes the head, exports and comments, then as much remaining
body as fits in 6,000 characters. For projects below 40 mapped files, batches may cross functional parts; larger projects keep batches within a part. Every batch has at most 10
files and 40,000 characters (about 25,000 input tokens including CLI context). Parts are described in a second pass from
file descriptions, including child parts. Oversized parts are reduced through bounded intermediate descriptions until they fit. Provider estimates share one prepared worksheet calculation. Missing or malformed items are retried
once. State records source fingerprints and pending changes; a failed or agent-free
update cannot accidentally mark an old description as current.

The project summary uses the part descriptions, the first 60 README lines. It gives two plain sentences about the product and its users.
Unknown purpose or audience is reported in missing, with the project's own description
shown instead. Its cache changes when this evidence changes, including README-only
edits; the engine keeps the entire saved map unchanged when an update has no naming plan.

Codex and Kimi run in a fresh home and working directory with login stores linked,
not copied. Claude also uses a fresh home when a credentials file is available.
Without that file, it keeps the original HOME for Keychain login and uses no
generated Claude configuration directory. Its working directory remains empty. Claude runs in safe mode without tools; Codex uses a read-only sandbox,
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
stale or local-only readings produce no automatic choice. `why` then says whether every signed-in plan is nearly empty (`low`), a reading is missing (`unknown`) or none was asked for (`none`). The quote names an explicit plan only when its command and local sign-in are present.
Automatic selection also requires that local evidence. Explicit make calls still report any
sign-in refusal from the actual CLI. The engine must still obtain the operator's approval.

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

The estimate includes all readable project code, configuration, documentation and editable data,
excluding generated output, lock files, hidden project-tool settings and files over 2 MiB.
All mapped files determine stats.files; progress.total counts the files selected for description in this run. Progress.phase is `saving` until the map is saved and sent, then `finished`. It separates file naming
from part descriptions, the project summary and flows, so those phases do not add fake files.

Current complete small-map measurements (including the project summary):

| Plan | Files | Calls | Estimate | Actual tokens | Error |
| --- | ---: | ---: | ---: | ---: | ---: |
| Claude | 12 | 5 | 12,873 | 13,279 | 3.1% low |
| Codex | 3 | 3 | 34,285 | 34,446 | 0.5% low |

The Claude run included two source batches, one part batch, a summary and flows.
The Codex run included one source batch, one part batch and a summary. The measured
Codex CLI context explains its higher quote even for short projects; small functional
parts no longer force a separate source call each.

Large runs use a plan-specific 400,000-token ceiling. Every part receives bounded source evidence; file descriptions are selected by entry points, routes, incoming dependencies and recent changes. `describes` and `describesByPlan` expose the planned subset before approval. Deferred filenames persist in the checkpoint so unchanged files are not added automatically by update. Retry calls also consume the run allowance; capped file retries preserve the reserved allowance for parts and the project summary. Map planning scans dependency paths and routes without constructing an unused full symbol catalogue.

Bounded part worksheets spread source comments or declarations across folders, include folder counts and available first-pass file texts, and use at most 3,900 characters per part. A hash of every member invalidates the part cache even if the sampled evidence is unchanged. Tests and fixtures rank after product files. Deferred counts use plain language and grouped digits.

Story worksheets carry only part IDs, names and short descriptions, with product areas before supporting material and links ordered by weight. Source evidence follows entry chains across several areas. Invalid naming answers receive field-specific correction feedback; overlong short descriptions are cut at a word boundary. Rejection reasons stay in naming-state.json, while the visible map has one failed-file count and one deferred-file count. Pending failures remain eligible for the next update.

Failed updates with no completed file or part descriptions leave the map bytes unchanged and record only the error in engine state. Progress identifies the new attempt so the screen can distinguish it from the old completed map. Partial updates may save newly completed descriptions, but keep the previous commit until the run finishes. Visible missing notices group files and parts and use plain guidance; model diagnostics stay in the naming checkpoint.

Flow steps retain the actual direction of a reply. A reversed dependency is allowed only after a forward step between those parts in the same story and with explicit return/reply wording. Invalid steps reject the whole story rather than silently removing a step. Internal .trantor/.git metadata and recognised generated Graft notes do not contribute to the omitted-file notice.

`trantor map show --quick --json` never waits for the quote of a project without a map: it answers `counting` with the
number of files and has the quote worked out beside it. The quote is kept in `quote.json` until a file changes.
