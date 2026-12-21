import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const out = resolve(root, '.agent-bus-out/startup-trust-drill');
mkdirSync(out, { recursive: true });
const base = process.argv.includes('--base');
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
const genesis = read('desktop/src-tauri/src/genesis.rs');
const trust = read('desktop/src-tauri/src/startup_trust.rs')
  .replace(/^\/\/!.*\n/, '')
  .replaceAll('#[tauri::command]', '')
  .replaceAll('tauri::', 'crate::tauri::');
const source = readFileSync(resolve(root, 'test/desktop/startup-trust-harness.rs'), 'utf8')
  .replace('// PANES_SOURCE', slice(panes, 'pub(crate) fn orch_pane_from_rows', '// Only the latest')
    + slice(panes, 'pub(crate) fn visible_screen(', '/// Is this seat writing'))
  .replace('// GENESIS_SOURCE', slice(genesis, 'async fn kickoff_with_trust(', '// Ordinary genesis'))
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
tokio = { version = "1", features = ["rt-multi-thread", "time", "macros"] }
`);
execFileSync('cargo', ['test', '--offline', '--manifest-path', resolve(out, 'Cargo.toml'), '--', '--test-threads=1'],
  { cwd: root, stdio: 'inherit', timeout: 120000,
    env: { ...process.env, CARGO_TARGET_DIR: resolve(out, 'target') } });
