import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStoreRuntime } from "../../hub/store.mjs";
import { drillEnv } from "../drill-env.mjs";

const dir = mkdtempSync(join(tmpdir(), "json-persist-"));
const data = join(dir, "bus.json");
try {
  writeFileSync(data, JSON.stringify({ seq: 1 }));
  // Kill during a partial write, before rename can publish the next snapshot.
  const script = `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const data = process.argv[1];
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, value, ...args) => {
      if (String(path).startsWith(data)) {
        write(path, String(value).slice(0, 10), ...args);
        process.kill(process.pid, 'SIGKILL');
      }
      return write(path, value, ...args);
    };
    syncBuiltinESMExports();
    const { createStoreRuntime } = await import(${JSON.stringify(new URL("../../hub/store.mjs", import.meta.url).href)});
    const store = await createStoreRuntime({ STORE_KIND: 'json', ORG_ID: 'local', DATA: data });
    store.state.seq = 2;
    store.markDirty();
    store.persist();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script, data], { env: drillEnv(), stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [code, signal] = await once(child, "close");
  assert.equal(signal, "SIGKILL", `exit ${code}: ${stderr}`);
  assert.equal(JSON.parse(readFileSync(data, "utf8")).seq, 1);
  const store = await createStoreRuntime({ STORE_KIND: "json", ORG_ID: "local", DATA: data });
  assert.equal(store.state.seq, 1);
  store.state.seq = 3;
  store.markDirty();
  store.persist();
  assert.equal(store.persistHealth.view().ok, true);
  assert.equal(JSON.parse(readFileSync(data, "utf8")).seq, 3);
  console.log("json-persist-atomic: 5 checks passed");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
