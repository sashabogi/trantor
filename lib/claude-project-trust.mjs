import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";

// Edit only the requested JSON value: Claude's other fields, whitespace and number spellings survive.
function setField(raw, [key, ...rest], value) {
  const tokens = [...raw.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]:,]|[^\s{}\[\]:,]+/g)];
  if (tokens[0]?.[0] !== "{") throw new Error("Claude config trust path must contain objects");
  let found;
  let depth = 0;
  for (let i = 1; i < tokens.length - 1; i++) {
    const token = tokens[i][0];
    if (depth === 0 && token.startsWith('"') && tokens[i + 1]?.[0] === ":") {
      const start = i + 2;
      let end = start;
      let nested = 0;
      do {
        const t = tokens[end][0];
        if (t === "{" || t === "[") nested++;
        if (t === "}" || t === "]") nested--;
        end++;
      } while (nested > 0);
      if (JSON.parse(token) === key) {
        if (found) throw new Error("Claude config trust path has duplicate keys");
        found = { start: tokens[start].index, end: tokens[end - 1].index + tokens[end - 1][0].length };
      }
      i = end - 1;
    } else if (token === "{" || token === "[") depth++;
    else if (token === "}" || token === "]") depth--;
  }
  const replacement = rest.length ? setField(found ? raw.slice(found.start, found.end) : "{}", rest, value) : JSON.stringify(value);
  if (found) return raw.slice(0, found.start) + replacement + raw.slice(found.end);
  const at = tokens.at(-1).index;
  return raw.slice(0, at) + (tokens.length > 2 ? "," : "") + JSON.stringify(key) + ":" + replacement + raw.slice(at);
}

function readConfig(file) {
  try { return readFileSync(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return "{}"; throw error; }
}

// The caller must have created this directory in the current `trantor new` invocation.
export function trustCreatedClaudeProject(dir, env = process.env) {
  const file = join(env.CLAUDE_CONFIG_DIR || env.HOME || homedir(), ".claude.json");
  const project = realpathSync(dir);
  mkdirSync(dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 3; attempt++) {
    const original = readConfig(file);
    JSON.parse(original);
    const updated = setField(original, ["projects", project, "hasTrustDialogAccepted"], true);
    if (updated === original) return;
    let mode = 0o600;
    try { mode = statSync(file).mode & 0o777; } catch (error) { if (error.code !== "ENOENT") throw error; }
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, updated, { mode, flag: "wx" });
      // Claude rewrites this file too. Retry from its latest version before replacing it.
      if (readConfig(file) !== original) continue;
      renameSync(temp, file);
      return;
    } finally { rmSync(temp, { force: true }); }
  }
  throw new Error("Claude config changed while recording folder trust; retry after Claude finishes saving");
}
