import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { down } from "../../bin/crew/state.mjs";

const root = resolve('.agent-bus-out');
mkdirSync(root, { recursive: true });
const home = mkdtempSync(join(root, 'down-scope-'));
const statePath = join(home, 'crew-windows.txt');
const seed = 'alpha\therdrws\t__ws__\tw1\nalpha\therdr\tcodex\tp1\nbeta\therdrws\t__ws__\tw2\nbeta\therdr\tcodex\tp2\n';
const ctx = { home, statePath, project: 'alpha', env: { CREW_NO_PROC_KILL: '1' } };
const events = [];
const adapters = { herdr: { closeWorkspace: id => events.push(`close:${id}`), closePane: id => events.push(`close:${id}`) } };
const deps = { unregister: async (_, project, persona) => { events.push(`unregister:${project}:${persona}`); return { removed: true }; } };
const log = console.log;
let passed = 0;
async function check(name, fn) {
  writeFileSync(statePath, seed);
  events.length = 0;
  await fn();
  log(`ok ${++passed} - ${name}`);
}
try {
  console.log = line => events.push(line);
  for (const args of [['--all', '--yes'], ['--all'], []]) {
    await check(`project scope ${args.join(' ')}`, async () => {
      assert.equal(await down(ctx, args, adapters, deps), 0);
      assert.equal(readFileSync(statePath, 'utf8'), seed.split('\n').filter(l => l.startsWith('beta')).join('\n') + '\n');
      assert.ok(events.includes('close:w1'));
      assert.ok(!events.includes('close:w2'));
      assert.ok(!events.includes('unregister:beta:codex'));
      assert.ok(!events.some(e => e.includes('• beta')));
    });
  }
  await check('fleet --yes cannot bypass typed confirmation', async () => {
    assert.equal(await down(ctx, ['--fleet', '--yes'], adapters, { ...deps, confirmFleet: async () => false }), 1);
    assert.equal(readFileSync(statePath, 'utf8'), seed);
    assert.ok(!events.some(e => e.startsWith('close:')));
  });
  await check('fleet prints plan before confirmation and any stop', async () => {
    const confirmFleet = async () => {
      assert.ok(events.some(e => e.includes('• alpha')));
      assert.ok(events.some(e => e.includes('• beta')));
      assert.ok(!events.some(e => e.startsWith('close:')));
      return true;
    };
    assert.equal(await down(ctx, ['--fleet'], adapters, { ...deps, confirmFleet }), 0);
    assert.ok(events.includes('close:w1') && events.includes('close:w2'));
    assert.ok(!existsSync(statePath));
  });
  await check('noninteractive fleet refuses without changing state', async () => {
    assert.equal(await down(ctx, ['--fleet', '--yes'], adapters, deps), 1);
    assert.equal(readFileSync(statePath, 'utf8'), seed);
  });
} finally {
  console.log = log;
  rmSync(home, { recursive: true, force: true });
}
log(`${passed} passed`);
