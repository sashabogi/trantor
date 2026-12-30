# Live

Live shows pictures, models, films, sounds and progress as an agent makes them. An item belongs to one project and one maker. It is separate from chat and the Inbox: a progress change does not send a message or a push notification.

Start before a long render, training run, 3D task, series of media files or a web page. Add results as they arrive. Text and source code stay in their usual views. Announce Live once; a failed Live call must never hold up the work.

```sh
trantor live start "A model" --kind model --steps 5 --place "on a rented machine"
trantor live step "Shaping the surface" --n 2
trantor live progress 0.4 --left "about 10 minutes"
trantor live add output/preview.png --title "First surface"
trantor live add output/model.glb --poster output/preview.png
trantor live note "The edges are smoother"
trantor live cost '$3.40 of about $5.50'
trantor live done --saved "output/"
trantor live show
```

`start` prints an item id. Later calls use your session's newest running item; use `--id ID` to choose another. `show --id ID` includes its log. `log "a line"` appends a line, and `log -` reads stdin in batches. `stop "Interrupted" --line "The renderer stopped" --offer "Continue"` records a problem without killing any process. Repeat `--line` up to five times and `--offer` up to twice.

For a web page, use `start "A page" --kind page --url http://localhost:3000`. Page URLs must use HTTP or HTTPS on loopback. The URL refers to the machine serving the page; Live does not publish a local server to the Internet.

An item without news for 20 minutes is quiet: it says since when, stands still, and moves under the active ones. Quiet is not dead. The item stays running, and the next step, note, log line or file wakes it up. If your work reports less often, say so with `--quiet-after 180` (minutes, up to a week) on `start` or any later call; `relay_live` takes it as `quietAfter`. The hub decides and sends `quietSince`, the time of the last news, or `null`.

A new session is told at its start which items are still open, with the command that finishes each: an orchestrator hears of all items in its project, everyone else of their own. Nothing is closed for you.

Agents without a shell can use `relay_live` with the same action names. The tool accepts `file` for an accessible local path, or `data` (base64) and `name` for media. `value` carries an action's text or progress fraction; `lines` and `offers` carry lists. An add can also supply a local `poster` image.

Every request has a five second deadline. An error is a single line. `--quiet` still reports the error but exits successfully, so a preview failure does not stop the work. An older hub reports that Live is unavailable.

## Settings

The hub stores `enabled` (default `true`), `keepDays` (`7`, `30`, or `0` for never; default `30`) and `phone` (default `true`). Every machine uses the same values. Signed `GET /live/settings` returns them to anyone who can read a project. Only the hub owner can change them, with a partial `POST /live/settings`. Other signed-in people see the settings read only: “Only the hub owner can change these settings.” Changes emit a content-free `live.settings` stream event.

Turning Live off ends running items as done. Publishing writes return `{ off: true }` without changing items or files; the command silently exits successfully. Kept items remain readable. With phone display off, all public Live reads return `{ off: true, items: [] }`.

Only `live.open` stays in the Mac's local configuration: `"self"` opens Live automatically and `"sign"` shows its sign. For example, `trantor config set live.open sign`. There are no machine settings named `live.enabled`, `live.keepDays` or `live.phone`.

Agent briefs omit the Live instruction when the last observed answer from that hub said it was off. An unknown answer leaves the instruction on. This cached hint does not override the hub's current settings or prevent the client from checking again.

## Files and access

Live accepts PNG, JPEG, WebP, HEIC, GLB, USDZ, MP4, MOV, WebM, M4A, MP3 and WAV, recognized by their bytes. Files are at most 64 MiB, sent in pieces of at most 2 MiB. Repeating a piece is safe, including after a hub restart. Unfinished uploads expire after ten minutes. The project limit is 2 GiB, including reserved uploads. Each item keeps 60 entries: the first and newest stay while the oldest middle entries are removed.

The hub stores files privately under its data directory and keeps the facts in its JSON or Postgres store. Only the maker's key, the project's orchestrator and its owner may change an item. A person with project write access may remove an item. Phone reads require a signed key with project read access; the public listener rejects item and file writes.

An item becomes stopped when its maker and the item have both been silent for thirty minutes. Finished and stopped items expire according to the hub’s `keepDays`. Removing an item or project removes its Live copies; the project's original files are never touched.
