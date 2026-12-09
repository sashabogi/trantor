# Tests and reference verification

## Where tests live

| Area | Location and runner | Source |
| --- | --- | --- |
| Node hub/CLI/hooks/runner | `test/<area>/test*.mjs` and shell suites. The root runner discovers immediate subdirectories, separates quarantine and executes Node or bash per file. | [test/run.mjs:49](../../test/run.mjs#L49), [test/run.mjs:123](../../test/run.mjs#L123) |
| Turn telemetry | `test/hub/test-turn-telemetry.mjs` covers the store/route path; `test/runner/test-telemetry-ship.mjs` covers the local shipper. | [test/hub/test-turn-telemetry.mjs:2](../../test/hub/test-turn-telemetry.mjs#L2), [test/runner/test-telemetry-ship.mjs:1](../../test/runner/test-telemetry-ship.mjs#L1) |
| Dispatcher | `test/dispatcher/`, including evidence bridge, admission, rollout and verifier suites. PostgreSQL fixtures use an explicit test database URL or temporary local cluster; missing server binaries produce a skip. | [test/dispatcher/test-evidence-bridge.mjs:19](../../test/dispatcher/test-evidence-bridge.mjs#L19), [test/dispatcher/pg-fixture.mjs:9](../../test/dispatcher/pg-fixture.mjs#L9) |
| Desktop frontend | `desktop/src/**/*.test.ts` and `.test.tsx`, run by Vitest. Default environment is Node; individual DOM suites opt into happy-dom. | [desktop/vitest.config.ts:4](../../desktop/vitest.config.ts#L4) |
| Rust desktop | Tests in `desktop/src-tauri/src`, including in-module tests and separate test modules; Cargo manifest at `desktop/src-tauri/Cargo.toml`. CI builds frontend assets before Rust tests. | [desktop/src-tauri/src/lib.rs:13](../../desktop/src-tauri/src/lib.rs#L13), [desktop/src-tauri/src/update.rs:416](../../desktop/src-tauri/src/update.rs#L416), [.github/workflows/ci.yml:33](../../.github/workflows/ci.yml#L33) |
| Scrooge | `engine/test-routing.py` loads the routing implementation against synthetic capabilities without provider calls. | [engine/test-routing.py:15](../../engine/test-routing.py#L15) |
| iOS | Swift package tests under each `ios/Packages/<package>/Tests`; HubClient's manifest declares its test target. App-specific tests and simulator drill scripts also live under `ios/`. | [ios/Packages/HubClient/Package.swift:9](../../ios/Packages/HubClient/Package.swift#L9), [ios/AppTests/NotificationRouterTests.swift:1](../../ios/AppTests/NotificationRouterTests.swift#L1), [ios/Packages/Features/Tests/run-chat-drill.py:1](../../ios/Packages/Features/Tests/run-chat-drill.py#L1) |
| Packaging/release | `test/release/` and CLI release-selection regressions; the release workflow specifically runs the package-contents check. | [.github/workflows/release.yml:93](../../.github/workflows/release.yml#L93), [test/cli/test-app-release.mjs:5](../../test/cli/test-app-release.mjs#L5) |

## Choosing a test

Run the assigned test file from the repository root. For a Node example, `node test/cli/test-app-release.mjs` checks version selection without invoking the installer. For a frontend example, `npm --prefix desktop run test -- src/v2/shell/useAppUpdate.test.tsx` passes the file selector through the package's heavy-gate/Vitest command. Rust selectors go after the Cargo manifest option, for example `node bin/heavy-gate.mjs -- cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml version_compare_is_numeric_not_lexicographic`. Sources: [test/cli/test-app-release.mjs:5](../../test/cli/test-app-release.mjs#L5), [desktop/package.json:12](../../desktop/package.json#L12), [.github/workflows/ci.yml:41](../../.github/workflows/ci.yml#L41), [desktop/src-tauri/src/update.rs:461](../../desktop/src-tauri/src/update.rs#L461).

The integration runner is `npm test` → `node test/run.mjs`. It includes frontend tests, TypeScript, Rust build gating and Python routing, with timeout/concurrency controls. `node test/run.mjs --list` inventories suites and `--only TEXT` filters them, but the latter still runs the desktop slop surface gate first. Sources: [package.json:14](../../package.json#L14), [test/run.mjs:25](../../test/run.mjs#L25), [test/run.mjs:39](../../test/run.mjs#L39), [test/run.mjs:67](../../test/run.mjs#L67), [test/run.mjs:106](../../test/run.mjs#L106). Crew rule for this card: seats run only their own test file; the orchestrator owns the full integration run.

Fixtures need isolated identity and data roots before importing modules that cache paths. `test/isolate-bus.mjs` creates its world under `.agent-bus-out` and changes the child process environment; the test-hub helper supplies isolated environment and an available port, and exposes `stop()` for cleanup. A passing skip is not evidence that Postgres was exercised. Sources: [test/isolate-bus.mjs:5](../../test/isolate-bus.mjs#L5), [test/lib/test-hub.mjs:29](../../test/lib/test-hub.mjs#L29), [test/dispatcher/pg-fixture.mjs:26](../../test/dispatcher/pg-fixture.mjs#L26).

## This documentation card's focused check

The checker below is the card-owned test file. Save the JavaScript block as `.agent-bus-out/test-reference-14811.mjs` and run `node --test .agent-bus-out/test-reference-14811.mjs`. It resolves all reads from `import.meta.url`, never the shell's current directory. It checks seven pages, all relative link destinations and source line bounds, the single architecture diagram and exact CLI dispatch coverage. It does not validate the truth of prose or render Mermaid; those require source review and the card's reader drill.

```js
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const names = ['index', 'components', 'data-flow', 'cli', 'config-files', 'release-and-deploy', 'tests'];
const read = path => readFileSync(new URL(path, root), 'utf8');
let checkedLinks = 0;
for (const name of names) {
  test(`${name}: local links and source line bounds`, () => {
    const page = new URL(`docs/reference/${name}.md`, root);
    const source = readFileSync(page, 'utf8').replace(/```[\s\S]*?```/g, '');
    const links = [...source.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)];
    assert.ok(links.length > 0, `${name} has source links`);
    for (const [, target] of links) {
      if (/^[a-z]+:/i.test(target) || target.startsWith('#')) continue;
      const resolved = new URL(target, page);
      const anchor = resolved.hash;
      resolved.hash = '';
      assert.ok(existsSync(resolved), `${name}: missing ${fileURLToPath(resolved)}`);
      if (anchor.startsWith('#L')) {
        assert.match(anchor, /^#L\d+$/);
        const line = Number(anchor.slice(2));
        const count = readFileSync(resolved, 'utf8').split('\n').length;
        assert.ok(line > 0 && line <= count, `${target}: line exceeds ${count}`);
      }
      checkedLinks++;
    }
  });
}
test('CLI inventory exactly covers dispatch spellings', () => {
  const commands = [...read('bin/cli.mjs').matchAll(/case "([^"]+)"/g)].map(match => match[1]);
  const documented = [...read('docs/reference/cli.md').matchAll(/^\| `trantor ([^`]+)` \|/gm)].map(match => match[1]);
  const missing = commands.filter(command => !documented.includes(command));
  const extra = documented.filter(command => !commands.includes(command));
  console.log(`CLI source=${commands.length} documented=${documented.length} missing=${missing.length} extra=${extra.length}`);
  assert.equal(new Set(documented).size, documented.length, 'duplicate command rows');
  assert.deepEqual(missing, []);
  assert.deepEqual(extra, []);
  assert.equal(documented.length, commands.length);
});
test('one architecture diagram is present', () => {
  const count = names.reduce((total, name) => total + (read(`docs/reference/${name}.md`).match(/^```mermaid$/gm) || []).length, 0);
  assert.equal(count, 1);
  assert.match(read('docs/reference/index.md'), /^```mermaid\nflowchart /m);
  console.log(`Reference pages=${names.length} checked local links=${checkedLinks} diagrams=${count}`);
});
```

Run `node bin/slop-gate.mjs` as the required changed-file gate. Markdown is outside its lintable/commentable extensions, so a clean result for this card means no applicable code lint errors, not prose validation. Source: [bin/slop-gate.mjs:14](../../bin/slop-gate.mjs#L14).

For the crew's TypeScript diagnostic count, use the already-installed desktop compiler from the root: `npx --prefix desktop tsc --noEmit -p desktop`, capture its output and count `docs/reference/` matches. Markdown is not TypeScript input; report both compiler exit status and the match count rather than presenting zero matches as proof that compilation passed. The integration runner uses this desktop project selection too. Source: [test/run.mjs:73](../../test/run.mjs#L73).

The orchestrator's drill is to answer, using only these reference pages: where a turn travels from runner to hub to Postgres to the app, which file stores the hub URL, how release/deployment works, and what each CLI subcommand does. Compare the answers with the linked implementation at the [audited revision](index.md), keeping the unverified update-timer change and manual notarization procedure in [release and deploy](release-and-deploy.md) explicit. This is the acceptance drill supplied on card #14811, not a claim that the documentation checker exercised the running system.
