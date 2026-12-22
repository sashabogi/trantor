import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  .replace('// TRUST_SOURCE', trust);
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
// The runner's PATH can miss rustup's cargo; look there too, and skip loudly when there is none.
const cargo = [process.env.CARGO, resolve(process.env.HOME || '', '.cargo/bin/cargo')].find(p => p && existsSync(p)) || 'cargo';
try { execFileSync(cargo, ['--version'], { stdio: 'ignore' }); } catch {
  console.log('SKIP startup-trust drill: cargo is not installed on this machine');
  process.exit(0);
}
// The release runner has cargo but no downloaded crates, and --offline cannot get them (#17583). A
// machine that is really offline goes on with what it already has.
try { execFileSync(cargo, ['fetch', '--manifest-path', resolve(out, 'Cargo.toml')], { stdio: 'inherit', timeout: 120_000 }); } catch {
  console.log('startup-trust drill: could not fetch crates, using the local ones');
}
execFileSync(cargo, ['test', '--offline', '--manifest-path', resolve(out, 'Cargo.toml'), ...(retryBase ? ['wake_retry'] : []), '--', '--test-threads=1'],
  { cwd: root, stdio: 'inherit', timeout: 120000,
    env: { ...process.env, CARGO_TARGET_DIR: resolve(out, 'target') } });
