// #14655: docs/FEATURES.md is the source of truth for which features the canary watches. Each table
// row under "## Registry" names one probe by id; parsing it here keeps the doc and the code honest.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const REGISTRY_PATH = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "docs", "FEATURES.md");

const cellsOf = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());

/** The rows of the "## Registry" table: { id, feature, reads, origin }. Header and divider rows are
 *  dropped; a row without a backticked id is ignored rather than guessed at. */
export function parseRegistry(markdown) {
  const lines = String(markdown || "").split("\n");
  const start = lines.findIndex((l) => /^##\s+Registry\b/.test(l));
  if (start < 0) return [];
  const rows = [];
  for (const line of lines.slice(start + 1)) {
    if (/^##\s/.test(line)) break;
    if (!line.trim().startsWith("|")) continue;
    const [idCell = "", feature = "", reads = "", origin = ""] = cellsOf(line);
    const id = /^`([a-z0-9-]+)`$/.exec(idCell)?.[1];
    if (id) rows.push({ id, feature, reads, origin });
  }
  return rows;
}

export function loadRegistry(path = REGISTRY_PATH) {
  return parseRegistry(readFileSync(path, "utf8"));
}
