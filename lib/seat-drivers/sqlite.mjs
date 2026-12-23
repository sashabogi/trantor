import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

// #14663: remotehost carries no sqlite3 binary, so every CLI-spawn read fail-opened to null and glm
// seats reported ~0 tokens while never resuming. node's built-in SQLite is the primary reader now;
// engines promise only node >=18, so the module loads lazily and absence falls back to the CLI.
let nodeSqlite;
function nodeSqliteMod() {
  if (nodeSqlite !== undefined) return nodeSqlite;
  try { nodeSqlite = createRequire(import.meta.url)("node:sqlite"); } catch { nodeSqlite = null; }
  return nodeSqlite;
}

// One sqlite read as rows of raw values (CLI list mode split on "|"), or null — fail-open. An
// injected run pins the CLI path: the default prefers node:sqlite when this node carries it.
// Callers MUST alias their columns (c0, c1, …): node returns row OBJECTS, and JS reorders
// integer-like keys, so an unaliased `SELECT 10, 300` would flip the column order.
export function sqliteRows(dbPath, sql, run = spawnSync) {
  const mod = nodeSqliteMod();
  if (mod && run === spawnSync) {
    let db;
    try { db = new mod.DatabaseSync(dbPath, { readOnly: true }); } catch { return null; }
    try { return db.prepare(sql).all().map(Object.values); }
    catch { return null; }
    finally { try { db.close(); } catch {} }
  }
  let r;
  try { r = run("sqlite3", ["-readonly", dbPath, sql], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 }); }
  catch { return null; }
  if (!r || r.error || r.status !== 0) return null;
  return String(r.stdout || "").split("\n").filter((l) => l.trim() !== "").map((l) => l.split("|"));
}
