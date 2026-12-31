// The restart guard smokes the hub with the unit's own environment, and the smoke writes nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drillEnv } from "../drill-env.mjs";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const V1_SCHEMA = readFileSync(join(ROOT, "test/fixtures/hub-schema-v1.sql"), "utf8");

function restart(t, { unit, files = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "trantor-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const at = name => join(dir, name);
  for (const [name, text] of Object.entries(files)) writeFileSync(at(name), text);
  writeFileSync(at("unit"), unit(at));
  writeFileSync(at("hub.env"), `RELAY_DATA_DIR=${at("data")}\nRELAY_HOST=127.0.0.1\n`);
  writeFileSync(join(bin, "systemctl"), `#!/bin/bash\nif [ "$1" = show ]; then cat '${at("unit")}'; else echo "$*" >> '${at("calls")}'; fi\n`);
  writeFileSync(join(bin, "curl"), "#!/bin/bash\nprintf '{\"ok\":true}'\n");
  for (const name of ["systemctl", "curl"]) chmodSync(join(bin, name), 0o755);
  const run = spawnSync("bash", [join(ROOT, "deploy/restart-hub.sh")], { cwd: ROOT, encoding: "utf8", timeout: 60_000,
    env: { ...drillEnv(), HOME: dir, PATH: `${bin}:${process.env.PATH}`, RELAY_ENV_FILE: at("hub.env"), RELAY_AUTH: "off" } });
  let calls = "";
  try { calls = readFileSync(at("calls"), "utf8"); } catch {}
  return { status: run.status, output: run.stdout + run.stderr, calls };
}

test("a unit whose environment file points at a dead Postgres is refused, without its secret", t => {
  const { status, output, calls } = restart(t, {
    files: { "pg.env": "# database\nRELAY_STORE=pg\nRELAY_DATABASE_URL='postgres://u:s3cret$(touch x)&y@127.0.0.1:1/db'\n" },
    unit: at => `Environment=RELAY_EVENT_CAP=50000 RELAY_STORE=json\nEnvironmentFiles=${at("missing.env")} (ignore_errors=yes)\nEnvironmentFiles=${at("pg.env")} (ignore_errors=no)\n`,
  });
  assert.equal(status, 1, output);
  assert.match(output, /failed to initialise Postgres store/);
  assert.match(output, /REFUSED/);
  assert.doesNotMatch(output, /s3cret/);
  assert.equal(calls, "");
});

test("a required environment file that cannot be read stops the restart", t => {
  const { status, output, calls } = restart(t, { unit: at => `Environment=\nEnvironmentFiles=${at("missing.env")} (ignore_errors=no)\n` });
  assert.equal(status, 1, output);
  assert.match(output, /cannot read the unit's environment file .*missing\.env \(ENOENT\)/);
  assert.equal(calls, "");
});

test("the environment file is read by systemd's rules", async () => {
  const { parseUnitEnv } = await import("../../deploy/smoke-hub.mjs");
  assert.deepEqual(parseUnitEnv("# no\n; no\n\nA=1 # kept\n B = 'x \$HOME' \nC=\"say \\\"hi\\\"\"\nD=a\\\nb\nE=p&q=r\nbroken\n"),
    { A: "1 # kept", B: "x $HOME", C: 'say "hi"', D: "ab", E: "p&q=r" });
});

const everything = async pool => {
  const columns = (await pool.query("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema='public' ORDER BY 1,2")).rows;
  const rows = {};
  for (const name of new Set(columns.map(c => c.table_name))) rows[name] = (await pool.query(`SELECT to_jsonb(x) AS row, xmin::text FROM ${name} x ORDER BY 1`)).rows;
  return { columns, rows };
};

pgTest("a restart smoke reads Postgres and writes nothing, whatever steps are waiting", async t => {
  const connection = await postgresConnection();
  const databases = {
    current: V1_SCHEMA + "INSERT INTO turns(org_id,id,ts,project,agent,persona,machine,outcome,model,row) VALUES ('other','old',1,'p','a','a','m','completed','x','{}');"
      + "INSERT INTO tasks(id,org_id,title,status,source) VALUES (1,'other','a','done','cc-subagent'),(2,'other','a','done','cc-subagent');",
    first: V1_SCHEMA + "DROP TABLE devices, turns; ALTER TABLE tasks DROP COLUMN extra; INSERT INTO schema_meta VALUES (1,1);",
    empty: "",
  };
  for (const [name, sql] of Object.entries(databases)) {
    const admin = new pg.Client(connection);
    await admin.connect();
    await admin.query(`DROP DATABASE IF EXISTS smoke_${name}`);
    await admin.query(`CREATE DATABASE smoke_${name}`);
    await admin.end();
    const url = new URL(connection.connectionString || `postgres://${connection.user}@localhost:${connection.port}/`);
    url.pathname = `/smoke_${name}`;
    if (connection.host) url.searchParams.set("host", connection.host);
    const pool = new pg.Pool({ connectionString: String(url) });
    t.after(() => pool.end());
    if (sql) await pool.query(sql);
    const before = await everything(pool);
    const { status, output, calls } = restart(t, {
      files: { "pg.env": `RELAY_STORE=pg\nRELAY_ORG_ID=other\nRELAY_DATABASE_URL=${url}\n` },
      unit: at => `Environment=\nEnvironmentFiles=${at("pg.env")} (ignore_errors=no)\n`,
    });
    assert.equal(status, 0, output);
    assert.match(output, /hub smoke ok \(store: pg, \d+ database steps run at the start\)/);
    assert.match(calls, /restart trantor-hub/);
    assert.deepEqual(await everything(pool), before, name);
  }
});
