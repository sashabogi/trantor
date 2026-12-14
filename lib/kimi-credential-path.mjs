// No dependencies beyond node: lib/dispatcher/accounts.mjs ships in the hook snapshot (#14754).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// kimi 2.10+ keeps a login per environment in kimi-code-env-<hash>.json and leaves kimi-code.json
// empty, so the signed-in file is whichever one holds a token (newest wins), not a fixed name.
export function kimiCredentialPath(home = homedir()) {
  const dir = join(home, ".kimi-code", "credentials");
  const fallback = join(dir, "kimi-code.json");
  let names = [];
  try { names = readdirSync(dir).filter(n => /^kimi-code(-env-[A-Za-z0-9]+)?\.json$/.test(n)); } catch { return fallback; }
  const filled = names.map(n => join(dir, n)).filter(hasToken)
    .map(path => ({ path, mtime: statSync(path).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
  return filled[0]?.path ?? fallback;
}

function hasToken(path) {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const text = v => String(v ?? "").trim();
    return Boolean(data && (text(data.access_token) || text(data.refresh_token)));
  } catch { return false; }
}
