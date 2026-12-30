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

`update` names only the files whose content changed. Only one make or update runs per
project at a time; a second one is told so. `--background` detaches the run: it goes on after
the app or terminal that started it is gone, and ends without leaving a process behind. A
run that is cut off resumes where it stopped; a lock whose process died is taken back by the
next make, and `show` says in `error` that the last run stopped.

`show --json` answers one document: `state` (`none`, `making`, `ready`), the `map`, an
`estimate` of what a make would read (`files`, `tokens`, `with`, `plan`), live `progress`
while a make runs, how far the project is `behind` the map, and the `error` of the last run,
in words.

## The hub copy

After a make or update, the map is pushed to the hub, where the desktop app's Graph screen
reads it. The hub keeps one map per project and treats it like the project's board: the
people of that project read and write it, everyone else gets a refusal, and a map over two
megabytes is refused.
