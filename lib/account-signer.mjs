import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { keyPath, keysDir, load } from "./identity.mjs";
import { holdFileLock } from "./file-lock.mjs";
import { asString } from "./decode.mjs";

export const isAccountPersona = name => /^crew(?:-[a-f0-9]{12})?$/.test(name);
const record = project => join(dirname(keysDir()), "account-signers", `${encodeURIComponent(project)}.json`);

// Setup, heartbeat and seat starts can arrive together; only one may enroll this account at a time.
export async function withAccountSigner(project, work) {
  const file = record(project);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const release = await holdFileLock(file, { waitMs: 25_000 });
  if (!release) throw new Error(`This account is already enrolling into ${project}; try again shortly`);
  try { return await work(); } finally { release(); }
}

// Keep the chosen name across retries, including a lost enrollment response. Old accounts need no migration.
export function accountSignerName(project, { held } = {}) {
  const file = record(project);
  let name;
  try {
    name = asString(JSON.parse(readFileSync(file, "utf8"))?.name);
    if (!name || !isAccountPersona(name.slice(0, -(project.length + 1))) || !name.endsWith(`:${project}`)) {
      throw new Error("Invalid saved account signer name");
    }
  }
  catch (error) { if (error.code !== "ENOENT") throw error; }
  if (name && name !== held) return name;
  const legacy = `crew:${project}`;
  if (!held && !name && (existsSync(keyPath(legacy)) || load(legacy))) return legacy;
  name = `crew-${randomBytes(6).toString("hex")}:${project}`;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  try { writeFileSync(file, JSON.stringify({ name }), { flag: held ? "w" : "wx", mode: 0o600 }); }
  catch (error) { if (error.code !== "EEXIST") throw error; return accountSignerName(project); }
  return name;
}
