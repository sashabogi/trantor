// #17754: faults in real operations, with no production hooks.
import { spawn } from "node:child_process";
import { PROJECT } from "./_world.mjs";

export function fault(m, { action = "restoreCarry", match = "false", after = true, occurrence = 1, effect = "kill", options = {}, setup = "" } = {}) {
  const source = `
    import fs from 'node:fs';
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import * as carry from ${JSON.stringify(new URL('../../lib/carry.mjs', import.meta.url).href)};
    const root = process.env.ROOT;
    let count = 0;
    ${setup}
    for (const [object, names] of [[fs, ['writeFileSync','renameSync','linkSync','rmSync','mkdirSync','rmdirSync','symlinkSync','fsyncSync']], [cp, ['spawnSync']]]) {
      for (const name of names) {
        const original = object[name];
        object[name] = (...args) => {
          const hit = (${match}) && ++count === ${occurrence};
          const act = () => {
            if (${JSON.stringify(effect)} === 'kill') process.kill(process.pid, 'SIGKILL');
            const error = new Error('simulated ENOSPC'); error.code = 'ENOSPC'; throw error;
          };
          if (hit && !${after}) act();
          const result = original(...args);
          if (hit && ${after}) act();
          return result;
        };
      }
    }
    syncBuiltinESMExports();
    console.log(JSON.stringify(await carry[${JSON.stringify(action)}]({ project: process.env.PROJECT, env: process.env, ...${JSON.stringify(options)} })));
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { env: { ...m.env, ROOT: m.dir, PROJECT }, timeout: 90000 });
    let out = '', err = '';
    child.stdout.on('data', data => { out += data; });
    child.stderr.on('data', data => { err += data; });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (signal === 'SIGKILL') resolve({ killed: true });
      else if (code) reject(new Error(err + out));
      else { try { resolve(JSON.parse(out)); } catch { reject(new Error(err + out)); } }
    });
  });
}
