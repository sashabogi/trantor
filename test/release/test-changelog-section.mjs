// #14809: bin/changelog-section.mjs prints one release's CHANGELOG.md section for its GitHub release body.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { changelogSection } from '../../bin/changelog-section.mjs';

const MD = `# Changelog

## Trantor 2.1.62 (2026-12-05)

- App sixty two

## CLI 0.18.166 (2026-12-05)

- CLI one sixty six

## CLI 0.18.165 and Trantor 2.1.61 (2026-12-05)

- Shared release

## Trantor 2.1.6 (2026-11-01)

- Six, not sixty one
`;

test('an app tag picks the Trantor section and a CLI tag the CLI one', () => {
  assert.equal(changelogSection(MD, 'app-v2.1.62'), '- App sixty two');
  assert.equal(changelogSection(MD, 'v0.18.166'), '- CLI one sixty six');
});

test('a shared heading answers both of its tags', () => {
  assert.equal(changelogSection(MD, 'app-v2.1.61'), '- Shared release');
  assert.equal(changelogSection(MD, 'v0.18.165'), '- Shared release');
  assert.equal(changelogSection(MD, '2.1.61'), '- Shared release');
});

test('a version never matches a longer one that starts the same', () => {
  assert.equal(changelogSection(MD, 'app-v2.1.6'), '- Six, not sixty one');
  assert.equal(changelogSection(MD, 'v2.1.62'), null);
});

test('a missing or malformed version gives null', () => {
  assert.equal(changelogSection(MD, 'app-v9.9.9'), null);
  assert.equal(changelogSection(MD, 'latest'), null);
});

test('the CLI prints the real section and fails loudly on a missing one', () => {
  const bin = fileURLToPath(new URL('../../bin/changelog-section.mjs', import.meta.url));
  const ok = spawnSync(process.execPath, [bin, 'app-v2.1.62'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /^- /);
  assert.doesNotMatch(ok.stdout, /^## /m);
  const missing = spawnSync(process.execPath, [bin, 'app-v0.0.1'], { encoding: 'utf8' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /no CHANGELOG\.md section for "app-v0\.0\.1"/);
});
