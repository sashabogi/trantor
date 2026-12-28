import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { inspectFolder } from './inspect.mjs';
import { createProject } from './create.mjs';

export async function folderCommand(args, conventions) {
  const valued = new Set(['--inspect', '--folder', '--from', '--leave-out', '--brief', '--permissions']);
  const values = {}, positional = [];
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (valued.has(key)) {
      const value = args[++i];
      if (!value || value.startsWith('--')) throw new Error(`${key} needs a value.`);
      (values[key] ??= []).push(value);
    } else if (key === '--json' || key === '--adopt') { /* Accepted by the folder form. */ }
    else if (key.startsWith('--')) throw new Error(`Unknown option ${key}.`);
    else positional.push(key);
  }
  const one = key => values[key]?.at(-1);
  if (one('--inspect')) return inspectFolder(one('--inspect'));
  if (positional.length !== 1 || !one('--folder')) throw new Error('Use trantor new <name> --folder <path> --permissions ask|bypass.');
  return createProject({ name: positional[0], folder: resolve(one('--folder')), source: one('--from'), leaveOut: values['--leave-out'] ?? [], permissions: one('--permissions'),
    brief: one('--brief') ? readFileSync(one('--brief'), 'utf8') : '', conventions,
    progress: event => process.stderr.write('genesis-progress ' + JSON.stringify(event) + '\n') });
}
