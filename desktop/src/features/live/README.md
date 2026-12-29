# Live in the Mac app

The wire decoder and API follow the shared Live contract. Requests use the existing signed `hub_request` transport. Hub settings use `/live/settings`; only `live.open` uses this Mac's config. The existing owner-only `/keys/usage` read determines whether hub settings are editable. This feature does not change native identity enrollment.

`sideArea.ts` keeps the project's open state, Live/Browser selection, placement and width. Browser retains its existing native page and commands. Live starts beside chat once per new item, without moving focus, and waits while a document or review is in front. The composer integration uses the existing bound chat sender and draft attachment path.

The visible panel owns a 128 MiB file cache, with 64 MiB per file and signed 2 MiB chunks. Closing, switching projects or hiding the window releases it. Chat thumbnails have a separate 4 MiB cache. Three, GLTFLoader and OrbitControls load only when showing a GLB. Rendering is event driven. Local texture decoding uses `img-src blob:` without adding `blob:` to `connect-src`. Broken models, missing WebGL, lost contexts and USDZ use the poster.

Run only this feature's tests from the seat:

```
timeout 90s trantor run --timeout 75s -- node desktop/node_modules/vitest/vitest.mjs run desktop/src/features/live/live.test.tsx desktop/src/features/live/settings.test.tsx desktop/src/features/live/workspace.test.tsx desktop/src/features/live/actions.test.tsx desktop/src/features/live/detail.test.tsx --maxWorkers=4
timeout 90s trantor run --timeout 75s -- node desktop/node_modules/typescript/bin/tsc -p desktop/tsconfig.json --noEmit
node bin/slop-gate.mjs
node bin/slop-gate.mjs --surface desktop/src/features/live
```

The browser evidence and its fake-hub harness live in `.agent-bus-out/live/` in the seat worktree. Native browser content, transcripts and title/status chrome are fixture boundaries; the Workspace hooks, Rail, Live views and Settings navigation are the production components. The orchestrator owns the installed Mac app drill.
