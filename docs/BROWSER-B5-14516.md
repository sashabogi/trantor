# B5 gap review

Reviewed from `c2dc9eca`, containing integration base `e6f64da`.

Already implemented: artboard F, page strip/new/close, zoom and page zoom shortcuts,
native find, history and favorites stores, agent host grants, native project data-store
clearing, user-agent presets, device sizing and `browser_resize`. Preserve #14598's
fit default and session-only emulation.

Remaining gaps:

- Find feedback outlives its query; emptying the query leaves the match selected.
- History advertises Cmd+Y without handling it. Panel reads show empty lists during
  loading/failure, and permission revocation hides a row before success.
- Main-window popovers overlap a native child webview; DOM stacking cannot put them
  above it. Hide the page while these popovers are open.
- Browser settings has no menu action or controls.
- Release Inspector returns unsupported because Tauri's devtools feature is absent.

Context7 is unavailable in this session. The official
[Tauri WebviewWindow API](https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindow.html)
provides `clear_all_browsing_data` and `open_devtools` (release requires the `devtools`
feature). It exposes no native permission list/revoke API. The existing contract's
permissions are agent host grants, not camera/microphone grants. Existing storage
clearing uses the project's WKWebsiteDataStore and waits for completion before reload.

Verification will use the B5 Vitest file, TypeScript, the changed-file slop gate,
and Cargo for Rust changes. Native macOS behavior requires the orchestrator's built
artifact drill; this seat runs Linux.
