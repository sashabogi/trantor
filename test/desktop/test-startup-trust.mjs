import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const out = resolve(root, '.agent-bus-out/startup-trust-drill');
mkdirSync(out, { recursive: true });
const base = process.argv.includes('--base');
const retryBase = process.argv.includes('--retry-base');
const read = (file) => base
  ? execFileSync('git', ['show', `dba3ab5444aaa2176b9b3344e71fa9c3c44fd519:${file}`], { cwd: root, encoding: 'utf8' })
  : readFileSync(resolve(root, file), 'utf8');
function slice(text, start, end) {
  const from = text.indexOf(start);
  const to = text.indexOf(end, from);
  if (from < 0 || to < 0) throw new Error(`Missing source boundaries: ${start}, ${end}`);
  return text.slice(from, to);
}
const panes = read('desktop/src-tauri/src/panes.rs');
const asks = read('desktop/src-tauri/src/asks.rs');
const genesis = retryBase
  ? execFileSync('git', ['show', '4767f2bf:desktop/src-tauri/src/genesis.rs'], { cwd: root, encoding: 'utf8' })
  : read('desktop/src-tauri/src/genesis.rs');
const succession = read('desktop/src-tauri/src/succession/mod.rs');
const trust = read('desktop/src-tauri/src/startup_trust.rs')
  .replace(/^\/\/!.*\n/, '')
  .replaceAll('#[tauri::command]', '')
  .replaceAll('tauri::', 'crate::tauri::');
const bounded = read('desktop/src-tauri/src/bounded.rs').replace(/^\/\/!.*\n/gm, '').replace(/\n#\[cfg\(test\)\][\s\S]*$/, '\n');
// The bases from before the file existed never call it, so today's text serves them too.
const paneAccess = readFileSync(resolve(root, 'desktop/src-tauri/src/pane_access.rs'), 'utf8').replace(/\n#\[cfg\(test\)\][\s\S]*$/, '\n');
const source = readFileSync(resolve(root, 'test/desktop/startup-trust-harness.rs'), 'utf8')
  .replace('// PANES_SOURCE', slice(panes, 'pub(crate) fn orch_pane_from_rows', '// Only the latest')
    + slice(panes, 'const PROMPT_TEXT_MAX', '/// Credential shapes')
    + slice(panes, 'pub(crate) fn screen_lines(', '/// The visible screen of')
    + slice(panes, 'pub(crate) fn visible_screen(', '/// Is this seat writing'))
  .replace('// ASKS_SOURCE', slice(asks, 'fn picker_layout(', 'fn compact(')
    + slice(asks, 'fn numbered_option(', 'fn permission_screen('))
  .replace('// GENESIS_SOURCE', slice(genesis, 'enum PaneAgentState', '/// The refusal for a folder')
    + slice(succession, 'pub(crate) fn pane_process_info_readable', '/// The pid the graceful')
    + slice(genesis, 'async fn project_wake_run(', '// Ordinary genesis'))
  .replace('// TRUST_SOURCE', trust)
  .replace('// PANE_ACCESS_SOURCE', () => paneAccess)
  .replace('// BOUNDED_SOURCE', () => bounded);
writeFileSync(resolve(out, 'lib.rs'), source);
writeFileSync(resolve(out, 'Cargo.toml'), `[package]
name = "startup-trust-drill"
version = "0.0.0"
edition = "2021"
[workspace]
[lib]
path = "lib.rs"
[dependencies]
serde = { version = "1", features = ["derive"] }
serde_json = "1"
tokio = { version = "1", features = ["rt-multi-thread", "time", "macros", "process"] }
`);
// A suite has a HOME of its own, so rustup is looked for in the real one. Skip loudly when there is none.
const real = userInfo().homedir;
const env = { ...process.env, CARGO_HOME: process.env.CARGO_HOME || resolve(real, '.cargo'), RUSTUP_HOME: process.env.RUSTUP_HOME || resolve(real, '.rustup') };
const cargo = [process.env.CARGO, resolve(env.CARGO_HOME, 'bin/cargo')].find(p => p && existsSync(p)) || 'cargo';
try { execFileSync(cargo, ['--version'], { stdio: 'ignore', env }); } catch {
  console.log('SKIP startup-trust drill: cargo is not installed on this machine');
  process.exit(0);
}
// The release runner has cargo but no downloaded crates, and --offline cannot get them (#17583). A
// machine that is really offline goes on with what it already has.
try { execFileSync(cargo, ['fetch', '--manifest-path', resolve(out, 'Cargo.toml')], { stdio: 'inherit', timeout: 120_000, env }); } catch {
  console.log('startup-trust drill: could not fetch crates, using the local ones');
}
execFileSync(cargo, ['test', '--offline', '--manifest-path', resolve(out, 'Cargo.toml'), ...(retryBase ? ['wake_retry'] : []), '--', '--test-threads=1'],
  { cwd: root, stdio: 'inherit', timeout: 120000,
    env: { ...env, CARGO_TARGET_DIR: resolve(out, 'target') } });
