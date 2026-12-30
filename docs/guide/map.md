# The project map

The project map is a plain-words description of a project's code: what the parts are, what
they do for the shop or its users, which part hands work to which, and which requests the
server answers. It is written for a person who does not program. Whatever the map could not
find out stands in its `missing` list, never as a zero that looks like a fact.

## Making and updating

```sh
trantor map make --yes              # scan, group into parts, name everything
trantor map update --yes            # only what changed since the last map
trantor map show                    # print the map; --json for the raw document
```

`make` reads the project in your current folder, groups the files into parts (a part that
would swallow more than 15% of the code is split into smaller ones), and writes one JSON
document per project to Trantor's data folder. Before the first map it says how many files
and about how many tokens a make would read, and asks; `--yes` skips the question, and on a
machine without a terminal `--yes` is required.

Names come from a coding agent's CLI only after the operator allowed it
(`projects.<name>.map.namer` in `trantor config`, or `--with codex|claude|kimi` for one run).
Until then the map carries machine-made fallback names and says so in `missing`, so it never
looks like a finished map. Agent runs are read-only, at most two calls at once, in batches
of at most ten files or 40,000 characters, every call with a five-minute timeout that
halves after a failure, and a taste of the code is masked before it reaches the agent — a
secret in the source stays in the source. When the provider rate-limits a call, the run
pauses, says so in `progress`, and goes on from where it was.

`update` names only the files whose content changed. Updates run when you request them. Only one make or update runs per
project at a time; a second one is told so. `--background` detaches the run: it goes on after
the app or terminal that started it is gone, and ends without leaving a process behind. A
run that is cut off resumes where it stopped; a lock whose process died is taken back by the
next make, and `show` says in `error` that the last run stopped.

`show --json` answers one document: `state` (`none`, `making`, `ready`), the `map`, an
`estimate` of what a make would read (`files`, `tokens`, `with`, `plan`, and separate
`byPlan` token estimates before a plan is chosen), live `progress`
while a make runs, how far the project is `behind` the map, and the `error` of the last run,
in words. If the chosen agent is not signed in, the first make saves no map and explains
the failure. If an update gets no new descriptions, the older map keeps its time, saved version and texts; the error explains what stopped the attempt. This also applies when no plan is chosen. An interrupted update can keep new descriptions, but the saved version and distance behind the project change only when the run finishes.

## The hub copy

After a make or update, the map is pushed to the hub, where the desktop app's Graph screen
reads it. The hub keeps one map per project and treats it like the project's board: the
people of that project read and write it, everyone else gets a refusal, and a map over two
megabytes is refused. Uploads use the project identity, and the hub saves the map in its
JSON or Postgres store so it remains available after a restart.

Small projects (fewer than 40 mapped files) are grouped by what the files do: pages people use, requests and answers, shared calculations, stored information, instructions and project tools. HTML and page scripts belong with the page; code that listens for requests belongs with the server. Shared code stays separate. Editable JSON, YAML, CSV, SQL, text and Markdown appear with descriptions, so a search can find where prices or timetables are set. Generated files, locks, hidden tool settings and files over 2 MiB are left out; the map reports the count, excluding internal project metadata and generated map notes.

The quote and finished map count all mapped files. Progress counts the files selected for descriptions in this run, so a limited map or a small update can complete its bar. Progress also says whether it is describing files, parts, the project or actions. An update counts unchanged descriptions once. Plan quotes include each plan's estimate; the page names a plan only when its command and local sign-in are present. Without a usable login it asks you to sign in first.

The naming plan receives masked code, README and documentation text, but only structural information for data and configuration files (recognised column or field names, types and counts); other text files contribute only their filename and length, and unreadable structures only their filename. Unknown keys may be data themselves, so their names are omitted. Older content-based descriptions are regenerated.

A first map is saved as soon as its files and parts have descriptions. The project summary and stories are added afterwards. If that later work stops, the saved map remains available and says which descriptions are still to come. Large part descriptions are built from bounded sections; no naming prompt exceeds 40,000 characters.

Each run is limited to a quote of 400,000 tokens for its chosen plan. Above that limit, every part gets a description from bounded source evidence, while file descriptions go first to entry points, request handlers, heavily used files and recently changed files, with tests and fixtures last. The quote includes `files` (all mapped files) and `describes` (files selected for descriptions), with counts for each plan in `describesByPlan`. Remaining files keep their plain names, and the map says how many descriptions were deferred. Updates describe changed files; they do not silently fill the deferred backlog.

Generated Graft notes are recognised by the content of their index and omitted with or without Git; a user's own folder named `graft` is retained. Package metadata contributes only its own `name` and `description`, like the README; no other package values are sent.

For a large part, the description uses source comments or declarations spread across its folders, their file counts, and available file descriptions. Changes to any member cause the part to be checked again, even when that file is outside the bounded sample.

When a file cannot be described, the map reports one count and the next update tries those files again. A description that only exceeds the short-text limit is shortened at a word boundary. Story questions keep the product areas and spread their source examples across entry points, so a large project does not lose later parts of the map.

A story shows an answer travelling back to the part that asked for it. It can reverse a connection only when an earlier step in that story used it to ask for the answer.
