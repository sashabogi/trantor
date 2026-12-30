# lib/project-map — the engine behind `trantor map`

Makes and updates the project map: one JSON per project (`trantor/project-map@1`,
see `test/fixtures/project-map.json` for an example) that says in plain words what a
project is made of, how the parts use each other, and what changed recently.

The scanner, the code extractor, the import resolver, the naming fallbacks and the
secret masking are vendored from [Floorplan](https://github.com/haydenschmitty/floorplan)
v0.11.0 (`floorplan/`, MIT — see `LICENSE.floorplan`). Not taken: Floorplan's HTML
page, its server, its waitlist form and its health check.

- `floorplan/` — vendored from Floorplan, kept whole (said so at each file's head)
- `scan.mjs` — walks the project's files and records what each contains
- `routes.mjs` — finds the requests a hand-written server can receive
- `group.mjs` — groups files into the map's parts
- `name.mjs` — names parts, files and routes through an agent's CLI, with fallbacks
- `recent.mjs` — recent work, from git
- `engine.mjs` — make / update / show, storage, the operator's yes before model calls
- `hub-push.mjs` — sends the map to the hub's `/project-map` copy

## The routes it reads in a hand-written server

```js
//   if (req.method === "POST" && P === "/task") { ... }         a dispatch block
//   if (P !== "/task" || req.method !== "GET") return false;    a non-match guard (complement)
//   if (!((A && P === "/a") || (B && P === "/b"))) return false; a negated union of dispatches
//   const get = req.method === "GET" && P === "/review";         a boolean, used in ifs below
//   const isChat = P === "/session/chat";                        an alias, used with a method if
//   if (![...paths].includes(P)) return false;                   a path list (named or literal)
//   const WRITES = { "/propose": fn }; WRITES[P]                 a path→handler table
//   const m = /^\/projects\/([^/]+)\/checks$/.exec(P);           a regex over the path
//   if (["GET", "POST"].includes(req.method)) ...               a method list
// A path found without a method in the same place takes the method of the ifs it sits inside
// or the method guard next to it (if (req.method !== "POST") return false;). P.startsWith("/x")
// counts as a prefix route; a path with no method anywhere counts as method "*".
```
