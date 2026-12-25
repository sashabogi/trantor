#!/usr/bin/env node
// #17965: a suite killed outright leaves no fake Claude process and no Postgres server behind.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { test } from 'node:test';
import { discoverPostgresBinaries } from '../dispatcher/pg-fixture.mjs';

const url = path => JSON.stringify(new URL(path, import.meta.url).href);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Runs `body` in its own process, which prints one JSON line and then waits to be killed.
async function cutOff(body) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', `${body}\nsetInterval(() => {}, 1000);`], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = '';
  const said = new Promise((resolve, reject) => {
    child.stdout.on('data', data => {
      out += data;
      const line = out.split('\n').find(text => text.startsWith('{"fixture"'));
      if (line && out.includes(`${line}\n`)) resolve(JSON.parse(line));
    });
    child.once('exit', code => reject(new Error(`the fixture ended early (${code}): ${out}`)));
  });
  const got = await said;
  child.kill('SIGKILL');
  return got;
}

async function gone(check, what) {
  const deadline = Date.now() + 10_000;
  while (check() && Date.now() < deadline) await new Promise(done => setTimeout(done, 100));
  assert.equal(Boolean(check()), false, `${what} is still there after 10 s`);
}

test('a killed suite leaves no fake Claude and no home', async t => {
  const got = await cutOff(`import { helperWorld } from ${url('../lib/helper-world.mjs')};
const world = await helperWorld();
console.log(JSON.stringify({ fixture: true, pid: world.claude.pid, home: world.home }));`);
  t.after(() => { if (alive(got.pid)) process.kill(got.pid, 'SIGKILL'); rmSync(got.home, { recursive: true, force: true }); });
  await gone(() => alive(got.pid), 'the fake Claude process');
  await gone(() => existsSync(got.home), got.home);
});

test('a killed suite leaves no Postgres server', async t => {
  const found = discoverPostgresBinaries();
  if (found.status === 'missing') return t.skip(found.reason);
  const got = await cutOff(`import { postgresConnection } from ${url('../dispatcher/pg-fixture.mjs')};
const { host } = await postgresConnection();
const { readdirSync, readFileSync } = await import('node:fs');
const base = ${JSON.stringify(new URL('../../.agent-bus-out/', import.meta.url).pathname)};
let found;
for (const name of readdirSync(base).filter(n => n.startsWith('dispatcher-pg-'))) {
  try {
    const rows = readFileSync(base + name + '/pg-data/postmaster.pid', 'utf8').split('\\n');
    if (rows[4] === host) found = { pid: Number(rows[0]), cluster: base + name };
  } catch {}
}
console.log(JSON.stringify({ fixture: true, host, ...found }));`);
  if (!got.pid) return t.skip('PostgreSQL is configured from outside');
  t.after(() => { if (alive(got.pid)) process.kill(got.pid, 'SIGQUIT'); for (const dir of [got.cluster, got.host]) rmSync(dir, { recursive: true, force: true }); });
  await gone(() => alive(got.pid), 'the Postgres server');
  await gone(() => existsSync(got.cluster) || existsSync(got.host), 'its data or socket folder');
});
