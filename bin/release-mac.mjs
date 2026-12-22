import { isMain } from "../lib/is-main.mjs";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { CHECKS } from "./drill-mac-checks.mjs";
import { reportPath, validSha } from "./drill-mac-report.mjs";

const ROOT = dirname(import.meta.dirname);
const MAX_AGE = 2 * 60 * 60 * 1000;
// #17678: without this macOS lets pages load from localhost but blocks http://<name>.localhost, which
// is what portless and similar proxies serve. Web content only; the app's own requests keep the rule.
const WEB_CONTENT = "<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoadsInWebContent</key><true/><key>NSAllowsLocalNetworking</key><true/></dict>";
// #17761: without these WebKit hides the microphone and camera from every page. macOS shows the text
// once, when it asks for the app; Trantor asks for each site itself. The entitlements that go with
// them are in desktop/src-tauri/Entitlements.plist, named in tauri.conf.json for both builds.
const CAPTURE = "<key>NSMicrophoneUsageDescription</key><string>Sites you allow in Trantor's browser can use the microphone.</string><key>NSCameraUsageDescription</key><string>Sites you allow in Trantor's browser can use the camera.</string>";
const readJson = path => JSON.parse(readFileSync(path, "utf8"));

export function blockers(report, { version, sha }, now) {
  const problems = [];
  if (report?.schema !== 1) return ["invalid macOS drill report"];
  if (!validSha(report.sha) || report.sha !== sha) problems.push(`expected SHA ${sha}, got ${report.sha}`);
  if (report.version !== version) problems.push(`expected version ${version}, got ${report.version}`);
  const { startedAt, completedAt } = report;
  if (!Number.isSafeInteger(startedAt) || !Number.isSafeInteger(completedAt) ||
      startedAt > completedAt || completedAt > now || startedAt <= 0) {
    problems.push("incomplete or invalid drill timestamps");
  } else if (now - completedAt >= MAX_AGE) problems.push("drill report is at least 2 hours old");
  if (report.error) problems.push(report.error);
  const checks = report.checks ?? {};
  for (const name of new Set([...CHECKS, ...Object.keys(checks)])) {
    const row = checks[name];
    if (row?.status !== "pass") problems.push(`${name} — ${row?.reason || row?.status || "missing"}`);
  }
  return problems;
}

function releaseProblems(root, candidate, now) {
  const path = reportPath(root);
  try { return blockers(readJson(path), candidate, now); }
  catch (error) {
    return [`${error.code === "ENOENT" ? "missing" : "unreadable"} macOS drill report at ${path}`];
  }
}

function source(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const sha = git("rev-parse", "HEAD");
  if (!validSha(sha)) throw new Error("Cannot resolve release HEAD");
  const { version } = readJson(join(root, "desktop/src-tauri/tauri.conf.json"));
  if (!version || readJson(join(root, "desktop/package.json")).version !== version) {
    throw new Error("Align desktop/package.json and tauri.conf.json versions before building");
  }
  const dirty = git("status", "--porcelain", "--", "desktop", "package.json", "pnpm-lock.yaml");
  if (dirty) throw new Error(`Commit desktop build inputs before stamping ${sha}:\n${dirty}`);
  return { version, sha };
}

export function buildMac(mode, args, {
  root = ROOT, env = process.env, now = Date.now(), candidate = source(root), build = spawnSync, log = console.error,
} = {}) {
  if (!["candidate", "release"].includes(mode)) throw new Error("Expected candidate or release");
  const out = dirname(reportPath(root));
  mkdirSync(out, { recursive: true });
  if (mode === "release") {
    const problems = releaseProblems(root, candidate, now);
    if (env.TRANTOR_MAC_DRILL_OVERRIDE === "1") {
      const event = { at: new Date(now).toISOString(), ...candidate, bypassed: problems };
      log(`WARNING: TRANTOR_MAC_DRILL_OVERRIDE=1 — emergency release ${JSON.stringify(event)}`);
      appendFileSync(join(out, "mac-drill-overrides.jsonl"), JSON.stringify(event) + "\n", { mode: 0o600 });
    } else if (problems.length) {
      throw new Error(`release:mac refused:\n  ${problems.join("\n  ")}\nRun candidate:mac and trantor drill --mac on that app before signing.`);
    }
    if (!env.APPLE_SIGNING_IDENTITY) throw new Error("set APPLE_SIGNING_IDENTITY");
  }

  // Tauri merges the source identity into the bundle before signing. Both builds use the same stamp.
  const infoPlist = join(out, `mac-${candidate.sha}.plist`);
  writeFileSync(infoPlist, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict><key>TrantorGitSHA</key><string>${candidate.sha}</string>${WEB_CONTENT}${CAPTURE}</dict></plist>\n`);
  const config = JSON.stringify({ bundle: { macOS: { infoPlist } } });
  const bundle = mode === "candidate" ? ["--bundles", "app"] : [];
  const result = build("tauri", ["build", ...bundle, ...args, "--config", config], {
    cwd: join(root, "desktop"), env, stdio: "inherit",
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

if (isMain(import.meta.url)) {
  try { process.exitCode = buildMac(process.argv[2], process.argv.slice(3)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
