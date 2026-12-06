# B5 gap review

Reviewed from `c2dc9eca`, containing integration base `e6f64da`.

Already implemented: artboard F, page strip/new/close, zoom and page zoom shortcuts,
native find, history and favorites stores, agent host grants, native project data-store
clearing, user-agent presets, device sizing and `browser_resize`. Preserve #14598's
fit default and session-only emulation.

Gaps found before implementation:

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

Implemented in separate commits:

- Find feedback follows the current query/page and ignores late replies. An empty
  query clears selection; failed finds have their own message.
- Cmd+Y opens history. Panel reads distinguish loading, failure and empty lists,
  offer retry, and refetch after successful permission revocation.
- The main tab hides the native page while menu/panel/settings popovers are open,
  then restores it. Pop-out overlay placement stays with its existing toolbar webview.
- Browser settings exposes saved zoom and user agent, current device size and Fit.
  User-agent and clear-data failures are visible; successful clearing is confirmed.
- Inspector uses Tauri's devtools feature in release as well as debug builds.

Verification: B5 Vitest 43 tests, TypeScript, changed-file slop gate and targeted
Rust browser tests (101 on Linux). The Linux build excludes `backend_macos.rs`;
macOS compilation and behavior require the orchestrator's artifact drill.

Drill: On a loaded page, open More, History (also Cmd+Y), Favorites and Browser
settings. Their controls must be clickable over the native page. Find a word,
edit/erase the query, then switch pages. Select iPhone, return to Fit, change the
user agent and inspect `navigator.userAgent` in the release Inspector. Clear
browsing data in a disposable project and verify its sign-in/storage is removed
while another project's data remains. Permissions still mean agent host grants;
native camera/microphone permission management is not exposed by Tauri's window API.
