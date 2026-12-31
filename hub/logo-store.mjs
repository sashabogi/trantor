import { mkdirSync, readFileSync, writeFileSync, renameSync, openSync, fsyncSync, closeSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { withFileLock } from "../lib/file-lock.mjs";

function readFile(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code === "ENOENT") return null; throw error; }
}

function writeFile(file, row) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(row), { mode: 0o600 });
    const fd = openSync(temporary, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, file);
    const parent = openSync(dirname(file), "r");
    try { fsyncSync(parent); } finally { closeSync(parent); }
  } finally { rmSync(temporary, { force: true }); }
}

// This table/sidecar is deliberately outside snapshots, including older hubs' snapshots.
// One automatic object plus an optional chosen object: no duplicate current-picture payload.
export function createLogoStore({ pool, orgId, directory, readOnly = false }) {
  const filename = project => join(directory, `${encodeURIComponent(project)}.json`);
  const read = async project => pool
    ? (await pool.query("SELECT value FROM project_logos WHERE org_id=$1 AND project=$2", [orgId, project])).rows[0]?.value || null
    : readFile(filename(project));
  async function update(project, change) {
    if (readOnly) throw new Error("picture store is read-only");
    if (!pool) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const file = filename(project);
      return withFileLock(file, () => {
        const previous = readFile(file), next = change(previous);
        if (!isDeepStrictEqual(previous, next)) writeFile(file, next);
        return next;
      });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [`project-logo:${orgId}:${project}`]);
      const previous = (await client.query("SELECT value FROM project_logos WHERE org_id=$1 AND project=$2", [orgId, project])).rows[0]?.value || null;
      const next = change(previous);
      if (!isDeepStrictEqual(previous, next)) await client.query(
        "INSERT INTO project_logos(org_id,project,value) VALUES($1,$2,$3::jsonb) ON CONFLICT(org_id,project) DO UPDATE SET value=EXCLUDED.value",
        [orgId, project, JSON.stringify(next)]);
      await client.query("COMMIT");
      return next;
    } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
    finally { client.release(); }
  }
  async function migrate(projectMeta) {
    if (readOnly) return false;
    let changed = false;
    for (const [project, meta] of Object.entries(projectMeta)) {
      if (!Object.hasOwn(meta, "logo") && !Object.hasOwn(meta, "automaticLogo")) continue;
      const automatic = meta.automaticLogo || (meta.logo?.mode === "found" ? meta.logo : null);
      const chosen = meta.logo?.mode === "chosen" ? meta.logo : null;
      // Save first; a failed migration leaves the original payload intact for retry/restart.
      await update(project, previous => previous || { version: 1, automatic, chosen, finder: null });
      delete meta.logo; delete meta.automaticLogo;
      changed = true;
    }
    return changed;
  }
  return { read, update, migrate };
}
