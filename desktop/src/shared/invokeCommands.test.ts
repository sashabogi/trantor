// Every command a screen calls must exist in the Mac app (#18803): "Your setup" shipped to its
// page tests with a stubbed api while the app had no such command.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

const desktop = resolve(__dirname, '../..');

function registered(): Set<string> {
  const source = readFileSync(join(desktop, 'src-tauri/src/app.rs'), 'utf8').split('generate_handler![')[1];
  const list = source.slice(0, source.indexOf(']')).replace(/\/\/.*/g, '');
  return new Set(list.split(',').map(name => name.trim().split('::').pop() ?? '').filter(Boolean));
}

function called(): Map<string, string> {
  const calls = new Map<string, string>();
  for (const file of readdirSync(join(desktop, 'src'), { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file) || /\.test\./.test(file)) continue;
    const text = readFileSync(join(desktop, 'src', file), 'utf8');
    for (const [, name] of text.matchAll(/\binvoke(?:<[^()]*?>)?\(\s*['"]([a-z_]+)['"]/g)) calls.set(name, file);
  }
  return calls;
}

it('has a command in the app for every one the screens call', () => {
  const known = registered(), calls = called();
  expect(known.size).toBeGreaterThan(100);
  expect(calls.size).toBeGreaterThan(80);
  expect([...calls].filter(([name]) => !known.has(name))).toEqual([]);
});
