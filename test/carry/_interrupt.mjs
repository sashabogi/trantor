// #17754: interrupt the actual filesystem operation, without a timing race or a production test hook.
import { spawn } from "node:child_process";
import { once } from "node:events";
import assert from "node:assert/strict";
import { PROJECT } from "./_world.mjs";

export async function interrupt(m, edit = "", at = 1) {
  const source = `
    import fs from "node:fs";
    import {gitProcess as cp} from ${JSON.stringify(new URL('../../lib/carry/process.mjs', import.meta.url).href)};
    import { syncBuiltinESMExports } from "node:module";
    import { restoreCarry } from ${JSON.stringify(new URL("../../lib/carry.mjs", import.meta.url).href)};
    const root = process.env.ROOT, edit = process.env.EDIT;
    let count = Number(process.env.AT);
    const stop = () => {
      fs.writeSync(1, "interrupted");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
    };
    const rename = fs.renameSync, run = cp.spawnSync, link = fs.linkSync;
    fs.linkSync = (src, dst) => {
      link(src, dst);
      if (process.env.AT === "install" && String(dst) === root + "/README.txt") stop();
    };
    fs.renameSync = (src, dst) => {
      const target = String(src).startsWith(root + "/") && !String(src).startsWith(root + "/.git/");
      if (target && edit && --count === 0) fs.writeFileSync(src, edit);
      if (process.env.AT === "index" && String(dst) === root + "/.git/index") stop();
      rename(src, dst);
      if (target && !edit && --count === 0) stop();
    };
    cp.spawnSync = (cmd, args, opts) => {
      const checkout = args.includes("read-tree") && args.includes("-u");
      if (checkout && edit) fs.writeFileSync(root + "/README.txt", edit);
      const result = run(cmd, args, opts);
      if (checkout && !edit) stop();
      return result;
    };
    syncBuiltinESMExports();
    console.log(JSON.stringify(await restoreCarry({project: process.env.PROJECT, dir: root, quiet: true})));
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", source], {
    env: { ...m.env, PROJECT, ROOT: m.dir, EDIT: edit, AT: String(at) }, timeout: 45000,
  });
  let output = "", diagnostics = "";
  child.stdout.on("data", data => {
    output += data;
    if (output === "interrupted") child.kill("SIGKILL");
  });
  child.stderr.on("data", data => { diagnostics += data; });
  const [code, signal] = await once(child, "close");
  if (edit) { assert.equal(code, 0, diagnostics + output); return JSON.parse(output); }
  assert.equal(signal, "SIGKILL", diagnostics + output);
}
