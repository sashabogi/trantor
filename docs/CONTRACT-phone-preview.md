# Phone preview and changes contract (H1, #16559)

Version 1. All paths are relative to the hub. Requests use the existing Ed25519
signature headers, including the query string and exact JSON body. TLS terminates
at the hub; this version does not provide end-to-end encryption. URLs identify
host-local dev servers: the hub never fetches them or exposes their ports.

## Authorization and transport

Every request requires an explicit, nonempty `project`, canonicalized by the hub.
GETs carry it in the query; POSTs in JSON. Phone reads and diff comments require
approver (or owner) scope for that project. Publisher POSTs require write scope
(or higher), use the private listener, and are excluded from the public allowlist.
Targets belong to their registering signing key; only that key can refresh,
upload or stop them. Machine and worktree are descriptive labels, not credentials.
`host` is the enrolled signer's name, supplied by the hub, never the payload.
All responses use `Cache-Control: no-store`. Errors are `{error: string}`.

Numbers below are integers. Timestamps are Unix milliseconds. Clients poll while
visible (suggested 3 s), stop polling in the background, and show host, capture age
and stale state. No preview/control WebSocket or remote input is included here.

## Preview targets

`POST /phone/preview/target`

```json
{"project":"demo","id":"preview-unique-id","machine":"host-label","seat":"seat-label","worktree":"checkout-label","url":"http://localhost:3000/","port":3000,"title":"Web app"}
```

`id` is a publisher-generated stable opaque identifier (1–120 ASCII letters,
digits, `_`, `-`, `.`). Use a fresh id after restarting a publisher's sequence.
`machine`, `title` and at least one of `seat`/`worktree` are required. URL must be
HTTP(S), without credentials, and its effective port must equal `port`.
Repost the full target at least every 5 s while the server is running. Registration
returns `{target: Target}`. Re-registering preserves its latest snapshot.

`GET /phone/preview/targets?project=demo` returns
`{project, targets: Target[], staleAfterMs: 15000, serverTime}`.
Target is `{id, project, machine, seat, worktree, url, port, title, host,
updatedAt, stale, snapshot: SnapshotMetadata|null}`. `stale` means the registration
heartbeat is at least 15 s old. Snapshot metadata has its own freshness below.

`POST /phone/preview/stop` with `{project,id}` removes the target and image.
It returns `{ok:true}` (also if already absent). Call when the server stops.
A target expires after 30 minutes without a heartbeat. Restarting the hub clears
all previews; publishers must register again. A snapshot for an unknown target
returns 404; the publisher then registers and retries.

## Latest snapshot

`POST /phone/preview/snapshot`

```json
{"project":"demo","id":"preview-unique-id","sequence":1,"capturedAt":1800000000000,"mimeType":"image/png","data":"<base64 bytes>"}
```

Only PNG/JPEG; 2 MiB decoded maximum; strict base64 and signature bytes checked.
`sequence` is a positive safe integer increasing per target. Older/equal sequences
return 409. `capturedAt` must be within the last 30 s and no more than 5 s ahead
of hub time. Publish about every 3 s while the preview is active. Upload returns
`{snapshot: SnapshotMetadata}`. It also refreshes the target heartbeat.

`GET /phone/preview/snapshot?project=demo&id=preview-unique-id` returns
`{snapshot: SnapshotMetadata, data: "<base64 bytes>"}`; 404 until a frame exists.
Metadata is `{targetId, project, machine, host, sequence, capturedAt, receivedAt,
mimeType, size, ageMs, stale}`. `ageMs` is nonnegative time since capture;
`stale` becomes true at age >= 10 s or when the target heartbeat is stale.
Only the latest frame is retained. GET returns a stale frame with `stale:true`
until target expiry; it never presents old bytes as a fresh capture.

## Changes and per-file diffs

`POST /phone/changes` publishes one complete project view from the desktop relay.
An empty `files` array explicitly clears changes. The most recently accepted view
is authoritative (use one desktop relay per project).

```json
{"project":"demo","machine":"host-label","worktree":"checkout-label","sequence":1,"capturedAt":1800000000000,"files":[{"path":"src/app.ts","status":"modified","additions":2,"deletions":1,"diff":"--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1,2 @@\n-old\n+new\n+line\n","binary":false,"truncated":false}]}
```

Statuses: `added`, `modified`, `deleted`, `renamed`, `untracked`, `conflicted`.
Renames may include `oldPath`. Paths are relative, without `..`, backslashes or
control characters. Up to 1000 files, 256 KiB UTF-8 diff per file and 2 MiB total
serialized view. Binary files have an empty diff and `binary:true`; a publisher
that clips a diff must mark `truncated:true`. Capture clock limits match snapshots.
Sequence increases for the same signer/machine/worktree; a different source can
replace the view. A publisher restart continues its sequence from GET or uses a
monotonic clock-derived sequence.

`GET /phone/changes?project=demo` returns
`{project, machine, worktree, host, sequence, capturedAt, receivedAt, stale,
files:[{path,status,additions,deletions,binary,truncated,oldPath?}]}` (no diff text).
No view yet: the same shape with empty strings/zero timestamps, `files:[]`,
`stale:true`. Stale after 30 s; expires after 30 minutes.

`GET /phone/changes/diff?project=demo&path=src%2Fapp.ts` returns
`{project,machine,worktree,host,sequence,capturedAt,receivedAt,stale,file:FileChange}`
where `FileChange` includes `diff`. Unknown file/view returns 404.

## Diff line comments into orchestrator chat

Reuse `POST /session/prompt` with the existing queue/claim/ack/status lifecycle:

```json
{"project":"demo","text":"Could we simplify this condition?","diffComment":{"path":"src/app.ts","line":12,"side":"new","sequence":1}}
```

`side` is `old` or `new`; `line` is a positive safe integer; `sequence` is the
positive changes-view sequence the user saw. The optional `diffComment` is retained
as structured metadata and the hub prefixes queued text with
`Diff comment on src/app.ts:12 (new, changes 1):\n\n` so existing desktop relays
place the context into chat without changes. Comments may reference stale views;
they describe the reviewed revision and never edit files. Original plain prompts
remain unchanged. Response remains `{id,status:"queued"}`. Delivery is only
confirmed by the existing prompt status/ack, not by the enqueue response.

## Bounds and failure handling

The hub retains at most 128 targets, 32 changes views and 64 MiB of image/view
payload combined. Capacity errors return 429; oversized payloads return 413;
malformed fields return 400; scope/ownership failures return 403; missing auth
returns 401. Stop/expiry frees capacity. Do not retry 400/403 unchanged. For 409,
read the latest sequence before publishing again. The normal 4 MiB HTTP body cap
also applies. The public phone listener exposes only the four GET paths above;
comments use its existing `/session/prompt` route. Project scope is checked before
cache access; knowing another project's target id never grants access.
