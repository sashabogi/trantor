// #17754: faults in real operations, with no production hooks.
import { spawn } from "node:child_process";
import { PROJECT } from "./_world.mjs";

/// Which steps of a sweep to interrupt: an even spread with the first and last, or all with CARRY_SWEEP=all.
export function steps(total, keep = 4) {
  const all = Array.from({ length: total }, (_, i) => i + 1);
  if (process.env.CARRY_SWEEP === "all" || total <= keep) return all;
  return [...new Set(Array.from({ length: keep }, (_, i) => 1 + Math.round(i * (total - 1) / (keep - 1))))];
}

export function fault(m, { action = "restoreCarry", match = "false", after = true, occurrence = 1, effect = "kill", options = {}, setup = "" } = {}) {
  const source = `
    import fs from 'node:fs';
    import {gitProcess as cp} from ${JSON.stringify(new URL('../../lib/carry/process.mjs', import.meta.url).href)};
    import { syncBuiltinESMExports } from 'node:module';
    import * as carry from ${JSON.stringify(new URL('../../lib/carry.mjs', import.meta.url).href)};
    const root = process.env.ROOT;
    let count = 0, gitKilled = false; const trace = [];
    ${setup}
    for (const [object, names] of [[fs, ['writeFileSync','renameSync','linkSync','rmSync','mkdirSync','rmdirSync','symlinkSync','fsyncSync']], [cp, ['spawnSync']]]) {
      for (const name of names) {
        const original = object[name];
        object[name] = (...args) => {
          const selected = (${match});
          if (selected) trace.push([name, String(args[0]), name === "spawnSync" ? args[1] : String(args[1])]);
          const hit = selected && ++count === ${occurrence};
          const act = () => {
            if (${JSON.stringify(effect)} === 'trace') return;
            if (${JSON.stringify(effect)} === 'kill') process.kill(process.pid, 'SIGKILL');
            const error = new Error('simulated ENOSPC'); error.code = 'ENOSPC'; throw error;
          };
          if (hit && ${JSON.stringify(effect)} === 'gitkill') {
            const killed = original('python3', [${JSON.stringify(new URL('./_kill_git.py', import.meta.url).pathname)}, ...args.slice(0, 1), ...args[1]], args[2]);
            gitKilled = /CARRY_TEST_KILLED_GIT=/.test(String(killed.stderr));
            return killed;
          }
          if (hit && !${after}) act();
          let result;
          try { result = original(...args); } catch (error) { if (hit && ${after}) act(); throw error; }
          if (hit && ${after}) act();
          return result;
        };
      }
    }
    syncBuiltinESMExports();
    const result = await carry[${JSON.stringify(action)}]({ project: process.env.PROJECT, env: process.env, quiet: true, ...${JSON.stringify(options)} });
    if (${JSON.stringify(effect)} === "gitkill") result.gitKilled = gitKilled;
    console.log(JSON.stringify(${JSON.stringify(effect)} === "trace" ? { ...result, trace } : result));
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
      else { try { const row = JSON.parse(out); resolve(row); } catch { reject(new Error(err + out)); } }
    });
  });
}
