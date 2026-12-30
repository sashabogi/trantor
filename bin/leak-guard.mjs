#!/usr/bin/env node
// trantor leak-guard (#15155): refuses private details in tracked files.
//   node bin/leak-guard.mjs --staged | --all      (the pre-commit hook | CI and the release gate)
// Rules here name no private value; names only this machine knows sit in ~/.agent-bus/leak-deny.txt.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findSecrets } from "../lib/scrub.mjs";

export const NO_LIST = "leak-guard: NOT CHECKED for private names: no list on this machine (~/.agent-bus/leak-deny.txt). Only the general rules ran.";
const ALLOW_FILE = "configs/leak-guard.json";

const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\d|\.\d)/g;
// The lookbehind keeps a source directory such as features/home/<module> from reading as a home.
const HOME_PATH = /(?<![\w.-])\/(?:Users|home)\/([A-Za-z0-9][A-Za-z0-9._-]*)/g;
const TAILNET_HOST = /\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.ts\.net\b/gi;
const EMAIL = /[A-Za-z0-9][A-Za-z0-9._%+-]*@((?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,})\b/g;
// A retina asset (icon@2x.png) or a temp file name has the shape of an address and is not one.
const FILE_SUFFIX = /\.(?:png|jpe?g|gif|svg|webp|icns|ico|json|tmp|log|txt|md|m?js|tsx?|rs|sh)$/i;
const EXAMPLE_DOMAIN = /(?:^|\.)(?:example\.(?:com|org|net)|example|test|invalid|localhost)$/i;

/** Loopback, private, link-local and documentation ranges never identify a real machine. */
export function publicIpv4(octets) {
  if (octets.some(o => o.length > 1 && o.startsWith("0"))) return false;
  const [a, b, c, d] = octets.map(Number);
  if ([a, b, c, d].some(n => n > 255)) return false;
  if (a === 0 || a === 10 || a === 127 || a === 255) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 169 && b === 254) return false;
  if (a === 192 && b === 0 && c === 2) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

export function loadAllow(root) {
  const path = join(root, ALLOW_FILE);
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  return {
    homeNames: new Set((raw.homeNames || []).map(n => n.toLowerCase())),
    emails: new Set((raw.emails || []).map(e => e.toLowerCase())),
    files: raw.files || {},
    granted: new Set(Object.values(raw.files || {}).flat()),
  };
}

/** One word per line matches case-insensitively; /body/flags is a regex. Blank and # lines are skipped. */
export function parseDenyList(text) {
  const entries = [];
  String(text).split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const asRegex = /^\/(.+)\/([a-z]*)$/.exec(line);
    try {
      const regex = asRegex
        ? new RegExp(asRegex[1], asRegex[2].includes("g") ? asRegex[2] : asRegex[2] + "g")
        : new RegExp(line.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
      entries.push({ entry: index + 1, regex });
    } catch {
      entries.push({ entry: index + 1, invalid: true });
    }
  });
  return entries;
}

// A private or secret match is shown as its first character and its length, never in full.
const mask = text => `${text.slice(0, 1)}${"*".repeat(3)} (${text.length} chars)`;

function scanLine(line, allow, deny) {
  const found = [];
  for (const m of line.matchAll(IPV4)) {
    if (publicIpv4(m.slice(1, 5))) found.push({ rule: "ipv4", value: m[0], shown: m[0] });
  }
  for (const m of line.matchAll(HOME_PATH)) {
    if (!allow.homeNames.has(m[1].toLowerCase())) found.push({ rule: "home-path", value: m[0], shown: m[0] });
  }
  for (const m of line.matchAll(TAILNET_HOST)) found.push({ rule: "tailnet-host", value: m[0], shown: m[0] });
  for (const m of line.matchAll(EMAIL)) {
    if (EXAMPLE_DOMAIN.test(m[1]) || FILE_SUFFIX.test(m[1]) || allow.emails.has(m[0].toLowerCase())) continue;
    found.push({ rule: "email", value: m[0], shown: m[0] });
  }
  for (const s of findSecrets(line)) {
    found.push({ rule: `secret:${s.kind}`, shown: mask(line.slice(s.index, s.index + s.length)) });
  }
  for (const d of deny) {
    if (d.invalid) continue;
    d.regex.lastIndex = 0;
    const m = d.regex.exec(line);
    if (m && m[0]) found.push({ rule: "private-deny", shown: `deny-list entry ${d.entry}: ${mask(m[0])}` });
  }
  return found;
}

// An entry is a rule name (every match of that rule in the file) or rule=value (that one synthetic value).
// The allowlist file is itself scanned: a value it grants anywhere may be written in it.
function fileAllows(allow, file, hit) {
  const exact = `${hit.rule}=${hit.value}`;
  if (file === ALLOW_FILE && hit.value !== undefined && allow.granted.has(exact)) return true;
  return (allow.files[file] || []).some(entry => entry === exact || entry === hit.rule || hit.rule.startsWith(`${entry}:`));
}

/** Findings for one file's text: [{ file, line, rule, shown }]. */
export function scanText(file, text, allow, deny = []) {
  const findings = [];
  if (basename(file) === ".DS_Store") findings.push({ file, line: 0, rule: "ds-store", shown: "tracked Finder metadata" });
  if (text === null || text.includes("\0")) return findings;
  text.split("\n").forEach((line, index) => {
    for (const hit of scanLine(line, allow, deny)) {
      if (!fileAllows(allow, file, hit)) findings.push({ file, line: index + 1, rule: hit.rule, shown: hit.shown });
    }
  });
  return findings;
}

const git = (root, args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });

function filesToScan(root, mode) {
  const args = mode === "staged"
    ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]
    : ["ls-files", "-z"];
  return git(root, args).split("\0").filter(Boolean);
}

function contentOf(root, mode, file) {
  try {
    return mode === "staged" ? git(root, ["show", `:${file}`]) : readFileSync(join(root, file), "utf8");
  } catch {
    return null;
  }
}

export function scanRepo(root, mode, { denyPath = defaultDenyPath() } = {}) {
  const allow = loadAllow(root);
  const deny = existsSync(denyPath) ? parseDenyList(readFileSync(denyPath, "utf8")) : [];
  const files = filesToScan(root, mode);
  const findings = files.flatMap(file => scanText(file, contentOf(root, mode, file), allow, deny));
  return { findings, files: files.length, deny, withList: deny.some(entry => !entry.invalid) };
}

function defaultDenyPath() {
  return process.env.TRANTOR_LEAK_DENY || join(homedir(), ".agent-bus", "leak-deny.txt");
}

function main(argv) {
  const mode = argv.includes("--staged") ? "staged" : argv.includes("--all") ? "all" : null;
  if (!mode) {
    console.error("usage: node bin/leak-guard.mjs --staged | --all");
    return 2;
  }
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const { findings, files, deny, withList } = scanRepo(root, mode);
  for (const d of deny.filter(entry => entry.invalid)) {
    console.error(`leak-guard: deny-list entry ${d.entry} is not a valid regex; it was skipped`);
  }
  // #18936: a machine without the list still checks the general rules, but it must not read as a full pass.
  if (!withList) console.error(NO_LIST);
  const scope = mode === "staged" ? "staged" : "tracked";
  if (!findings.length) {
    console.log(`leak-guard: ${files} ${scope} file(s) clean (${deny.length} private deny-list entries)`);
    return 0;
  }
  for (const f of findings) console.error(`${f.file}:${f.line}: [${f.rule}] ${f.shown}`);
  console.error(`\nleak-guard: ${findings.length} finding(s) in ${scope} files. Replace each with a synthetic value`
    + ` (documentation IP, /Users/alice, example.com); a synthetic test value is allowlisted per file in ${ALLOW_FILE}.`);
  return 1;
}

// #17516: this script ships with scrub.mjs into other repos; its main guard must not add a package dependency.
const IS_MAIN = (() => { try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (IS_MAIN) process.exit(main(process.argv.slice(2)));
