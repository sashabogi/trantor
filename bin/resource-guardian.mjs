#!/usr/bin/env node
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { busDir } from '../lib/project.mjs';
import { createGuardianRuntime } from '../lib/guardian/runtime.mjs';
import { guardianService, GUARDIAN_LABEL } from '../lib/guardian/service.mjs';
import { createReleaseWatch } from '../lib/release-restart.mjs';

export async function main(args = process.argv.slice(2)) {
  const cmd = args[0] || 'status';
  const option = name => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
  const options = { bus: busDir(), hub: option('--hub'), duty: option('--duty') };
  if (['up', 'down', 'status'].includes(cmd)) return guardianService(cmd, options);
  if (!['run', 'once'].includes(cmd)) throw new Error('usage: resource-guardian.mjs run|once|up|down|status');
  const runtime = createGuardianRuntime(options);
  // #15783: between samples, a newer installed version replaces this process; its state is on disk.
  const watchRelease = cmd === 'run' ? createReleaseWatch({ label: GUARDIAN_LABEL, log: console.log }) : () => {};
  do {
    try { await runtime.tick(); }
    catch (error) { if (cmd === 'once') throw error; }
    if (cmd === 'once') await runtime.flush();
    else { void runtime.flush(); await sleep(runtime.config.sampleMs); watchRelease(); }
  } while (cmd === 'run');
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
