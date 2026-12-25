#!/usr/bin/env node
// #17965: the desktop tests run with a bounded number of workers, each with a bounded heap.
// Reads the config as text: loading it needs the desktop packages and one exact Node version.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const config = readFileSync(new URL('../../desktop/vitest.config.ts', import.meta.url), 'utf8');

test('workers are limited', () => {
  assert.match(config, /^\s*maxWorkers: 4,$/m);
  assert.match(config, /^\s*minWorkers: 1,$/m);
});

test('each worker has a memory limit', () => {
  assert.match(config, /forks: \{ execArgv: \["--max-old-space-size=2048"\] \}/);
});
