import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

const SOURCE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const RESOLVE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
const IMPORT_PATTERNS = [
  /\b(?:import|export)\s+(?:type\s+)?(?:[^"'`]*?\s+from\s+)?["']([^"']+)["']/g,
  /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
];

const normalize = file => file.replace(/\\/g, "/").replace(/^\.\//, "");
const fold = file => normalize(file).toLowerCase();

export function repoFiles(cwd, { includeUntracked = false } = {}) {
  const args = ["ls-files", "-z", "--cached"];
  if (includeUntracked) args.push("--others", "--exclude-standard");
  const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) {
    throw new Error(`git ls-files failed: ${result.error?.message || result.stderr.trim() || `exit ${result.status}`}`);
  }
  return [...new Set(result.stdout.split("\0").filter(Boolean).map(normalize))].sort();
}

function collisionIssues(files) {
  const groups = new Map();
  for (const file of files) {
    const key = fold(file);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(file);
  }
  const issues = [];
  for (const paths of groups.values()) {
    if (paths.length < 2) continue;
    issues.push(`case-gate: path collision: ${paths.join(" and ")} differ only in letter case; rename one path with git mv so case-insensitive filesystems can check out this tree.`);
  }
  return issues;
}

function resolutionCandidates(source, specifier) {
  const clean = specifier.split(/[?#]/, 1)[0];
  const base = posix.normalize(posix.join(posix.dirname(source), clean));
  const bases = [base];
  const jsExtension = /(\.[cm]?js)$/.exec(base);
  if (jsExtension) {
    const stem = base.slice(0, -jsExtension[1].length);
    bases.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`);
  }
  const candidates = [];
  for (const item of bases) {
    candidates.push(item);
    for (const extension of RESOLVE_EXTENSIONS) {
      candidates.push(`${item}${extension}`, posix.join(item, `index${extension}`));
    }
  }
  return [...new Set(candidates)];
}

function specifiers(source) {
  const found = new Set();
  for (const pattern of IMPORT_PATTERNS) {
    pattern.lastIndex = 0;
    for (const match of source.matchAll(pattern)) {
      if (match[1].startsWith(".")) found.add(match[1]);
    }
  }
  return found;
}

/** Two modules like agentTalk.ts and AgentTalk.tsx are two files on every disk. Yet an import of "./AgentTalk" tries
 * ./AgentTalk.ts first, and a disk that ignores case answers that with agentTalk.ts. Only an import without an ending
 * can go wrong that way, and it never means a stylesheet, so AgentTalk.tsx beside agentTalk.css is fine. */
function endinglessIssues(cwd, files) {
  const stems = new Map();
  for (const file of files) {
    const extension = RESOLVE_EXTENSIONS.find(ending => file.endsWith(ending));
    if (!extension) continue;
    const stem = file.slice(0, -extension.length), key = fold(stem);
    if (!stems.has(key)) stems.set(key, []);
    stems.get(key).push({ file, stem });
  }
  const pairs = new Map([...stems].filter(([, group]) => new Set(group.map(one => one.stem)).size > 1));
  // The same name with the same ending is a path collision and reported as one.
  for (const [key, group] of pairs) if (new Set(group.map(one => fold(one.file))).size < 2) pairs.delete(key);
  if (!pairs.size) return [];
  const issues = [];
  for (const file of files.filter(file => SOURCE.test(file) && existsSync(join(cwd, file)))) {
    for (const specifier of specifiers(readFileSync(join(cwd, file), "utf8"))) {
      const group = pairs.get(fold(posix.normalize(posix.join(posix.dirname(file), specifier))));
      if (group) issues.push(`case-gate: ambiguous import: ${file} imports ${JSON.stringify(specifier)}, which can mean ${group.map(one => one.file).join(" or ")} where letter case is ignored; rename one of them with git mv.`);
    }
  }
  return issues;
}

function importIssues(cwd, files, importFiles) {
  const exact = new Set(files);
  const insensitive = new Map();
  for (const file of files) {
    const key = fold(file);
    if (!insensitive.has(key)) insensitive.set(key, []);
    insensitive.get(key).push(file);
  }
  const issues = [];
  for (const file of importFiles.filter(file => SOURCE.test(file) && exact.has(file))) {
    const text = readFileSync(join(cwd, file), "utf8");
    for (const specifier of specifiers(text)) {
      const candidates = resolutionCandidates(file, specifier);
      if (candidates.some(candidate => exact.has(candidate))) continue;
      const matches = new Map();
      for (const candidate of candidates) {
        for (const actual of insensitive.get(fold(candidate)) || []) matches.set(actual, candidate);
      }
      for (const actual of matches.keys()) {
        issues.push(`case-gate: import case mismatch: ${file} imports ${JSON.stringify(specifier)}, but only ${actual} matches; correct the import's letter case or rename the imported file.`);
      }
    }
  }
  return issues;
}

export function caseGate({ cwd = ".", includeUntracked = false, importFiles } = {}) {
  const files = repoFiles(cwd, { includeUntracked });
  const imports = (importFiles || files).map(normalize);
  return [...collisionIssues(files), ...endinglessIssues(cwd, files), ...importIssues(cwd, files, imports)];
}
