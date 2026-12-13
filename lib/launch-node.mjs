// #14646: launchd launchers once pinned `process.execPath` — under Homebrew that is a versioned
// Cellar path, and `brew upgrade node` deletes it: launchd restarts the job into exit 126 and a
// seat goes silently dark for days. Every launcher written via this lib resolves node at EXEC
// time (`command -v node` with the written PATH, then the stable symlinks) — never a Cellar path.
import { existsSync } from "node:fs";

/** Stable node locations that survive a `brew upgrade` (symlinks, never versioned Cellar dirs). */
export const NODE_FALLBACKS = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];

const shellQuote = (value) => `'${String(value).replaceAll("'", `'\\''`)}'`;

/** Bash lines that leave NODE_BIN pointing at a live node, resolved at exec time. Embed AFTER the
 *  launcher has exported its PATH, so `command -v node` resolves with the written PATH. `override`
 *  names an env var that wins over the resolution (the herdr restore script's TRANTOR_NODE_BIN).
 *  Written without `&&` or `<` so a plist <string> can embed it as legal XML without escaping. */
export function nodeResolverSnippet({ override = "" } = {}) {
  const head = override
    ? `NODE_BIN="\${${override}:-\$(command -v node 2>/dev/null)}"`
    : `NODE_BIN="$(command -v node 2>/dev/null)"`;
  return `${head}
case "$NODE_BIN" in
  */Cellar/*) NODE_BIN="" ;;   # versioned Homebrew path: the next upgrade deletes it
esac
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN=""
  for trantor_node in ${NODE_FALLBACKS.join(" ")}; do
    if [ -x "$trantor_node" ]; then NODE_BIN="$trantor_node"; break; fi
  done
fi`;
}

/** A `bash -c` body for launchd plists: resolve node at exec time, then exec script with args. */
export function stableNodeExec(script, args = []) {
  return `${nodeResolverSnippet()}
exec "$NODE_BIN" ${[script, ...args].map(shellQuote).join(" ")}`;
}

const XML_UNESCAPE = (s) => String(s)
  .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
  .replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** The <string> values of a plist's ProgramArguments array, XML-unescaped. */
export function plistProgramArguments(xmlText) {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(String(xmlText || ""));
  if (!block) return [];
  return [...block[1].matchAll(/<string>([\s\S]*?)<\/string>/g)].map((m) => XML_UNESCAPE(m[1]));
}

/** Absolute paths a shell command names as must-exist: the program `exec` hands control to, and
 *  quoted absolute paths (the quoting Trantor's writers use for binaries and scripts). Command
 *  substitutions are stripped first — a `$(command -v node …)` fallback resolves at exec time,
 *  and the resolver's guarded candidates are unquoted, so neither is picked up as pinned. */
export function commandPinnedPaths(command) {
  const stripped = String(command || "").replace(/\$\([^)]*\)/g, " ");
  const found = new Set();
  for (const m of stripped.matchAll(/\bexec\s+("[^"]+"|'[^']+'|[^\s;|&]+)/g)) {
    const token = m[1].replace(/^["']|["']$/g, "");
    if (token.startsWith("/") && !token.includes(" ")) found.add(token);
  }
  for (const m of stripped.matchAll(/['"]\/[^'"]*['"]/g)) {
    const path = m[0].slice(1, -1);
    if (path.startsWith("/")) found.add(path);
  }
  return [...found];
}

/** Every path a com.trantor.* plist names as must-exist: ProgramArguments entries that ARE paths,
 *  plus the paths pinned inside command strings. */
export function plistPinnedPaths(xmlText) {
  const found = new Set();
  for (const arg of plistProgramArguments(xmlText)) {
    if (arg.startsWith("/") && !arg.includes(" ")) found.add(arg);
    for (const path of commandPinnedPaths(arg)) found.add(path);
  }
  return [...found];
}

/** Pinned must-exist paths in a launcher SCRIPT: its exec line and its BIN/CLI assignments. Log
 *  and marker assignments are created on write, never programs — and an `export` of env values
 *  may quote arbitrary paths inside rules text, so those lines are skipped entirely. */
export function scriptPinnedPaths(text) {
  const lines = String(text || "").split("\n")
    .filter((l) => /^\s*(exec\b|[A-Za-z0-9_]*(?:NODE_BIN|HERDR_BIN|CLI)\s*=)/.test(l));
  return commandPinnedPaths(lines.join("\n"));
}

// A seat worktree path is wrong even while it still exists: the seat that wrote it is pruned the
// moment its work ends, orphaning the launcher (#15982). Detected by the `.agent-bus/worktrees/`
// segment the bus layout guarantees, whether the bus dir is the default or an override.
const WORKTREE_RE = /\.agent-bus\/worktrees\//;

/** Every fault a launcher's pinned paths carry for the doctor: a path that is gone, a seat-worktree
 *  path (wrong even while it exists — the seat is pruned), and a Homebrew Cellar path (wrong even
 *  while it exists — the next upgrade deletes it). */
export function launcherPathFindings(pinnedPaths) {
  const findings = [];
  for (const path of pinnedPaths) {
    if (path.includes("/Cellar/")) findings.push({ kind: "cellar", path });
    else if (WORKTREE_RE.test(path)) findings.push({ kind: "worktree", path });
    else if (!existsSync(path)) findings.push({ kind: "missing", path });
  }
  return findings;
}
