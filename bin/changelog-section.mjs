#!/usr/bin/env node
// #14809: print one release's CHANGELOG.md section, the body for its GitHub release:
//   gh release create app-v2.1.63 <dmg> --notes "$(node bin/changelog-section.mjs app-v2.1.63)"
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** Which heading words a tag or version names: app-v* is the app, v* the CLI, a bare version either. */
function wanted(ref) {
  const m = /^(app-v|v)?(\d+\.\d+\.\d+)$/.exec(ref.trim());
  if (!m) return null;
  const product = m[1] === 'app-v' ? 'Trantor' : m[1] === 'v' ? 'CLI' : '(?:Trantor|CLI)';
  return new RegExp(`\\b${product} ${m[2].replaceAll('.', '\\.')}(?![\\d.])`);
}

/** The body under the first "## " heading naming the release, without the heading; null when none. */
export function changelogSection(md, ref) {
  const want = wanted(ref);
  if (!want) return null;
  const lines = md.split(/\r?\n/);
  const start = lines.findIndex(l => l.startsWith('## ') && want.test(l));
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(l => l.startsWith('## '));
  return (end < 0 ? rest : rest.slice(0, end)).join('\n').trim();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ref = process.argv[2] ?? '';
  const md = readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');
  const body = changelogSection(md, ref);
  if (!body) {
    console.error(`changelog-section: no CHANGELOG.md section for "${ref}". Write it first; usage: changelog-section <app-vX.Y.Z | vX.Y.Z | X.Y.Z>`);
    process.exit(1);
  }
  console.log(body);
}
