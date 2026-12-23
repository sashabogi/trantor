// #17754: design4's source budget also applies after wrapping long lines.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';

test('design4 library stays within 1,550 lines and 140 characters per line', () => {
  const directory = new URL('../../lib/carry/', import.meta.url);
  const files = [new URL('../../lib/carry.mjs', import.meta.url),
    ...readdirSync(directory).filter(name => name.endsWith('.mjs')).map(name => new URL(name, directory))];
  let total = 0;
  const long = [];
  for (const file of files) {
    const source = readFileSync(file, 'utf8'), lines = source.split('\n');
    if (source.endsWith('\n')) lines.pop();
    total += lines.length;
    lines.forEach((line, index) => {
      if (line.length > 140) long.push(`${file.pathname.split('/').at(-1)}:${index + 1} (${line.length})`);
    });
  }
  assert.ok(total <= 1550, `${total} library lines; maximum 1550`);
  assert.equal(long.length, 0, `${long.length} lines exceed 140 characters: ${long.slice(0, 5).join(', ')}`);
});
