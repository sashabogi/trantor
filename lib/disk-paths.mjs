import { dirname, resolve } from 'node:path';

export const pathSet = paths => new Set(paths.filter(Boolean).map(path => resolve(path)));

// Normalize once, then compare whole path components instead of every pair of rows.
export function hasAncestor(paths, path, inclusive = true) {
  if (!path) return false;
  let current = resolve(path);
  if (!inclusive) {
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
  for (;;) {
    if (paths.has(current)) return true;
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
export function ancestorSet(paths) {
  const all = new Set();
  for (const path of paths) {
    if (!path.startsWith('/')) continue;
    let current = resolve(path);
    while (!all.has(current)) {
      all.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return all;
}
