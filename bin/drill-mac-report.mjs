import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { asString } from "../lib/decode.mjs";
import { CHECKS } from "./drill-mac-checks.mjs";

export const reportPath = root => join(root, ".agent-bus-out", "drill-mac.json");
export const validSha = value => /^[a-f0-9]{40}$/.test(asString(value) ?? "");

export function candidateInfo(path, plist) {
  const { CFBundleIdentifier, CFBundleExecutable, CFBundleShortVersionString: version, TrantorGitSHA } = plist;
  if (CFBundleIdentifier !== "com.trantor.desktop" || CFBundleExecutable !== "Trantor" || !version) {
    throw new Error("Expected a Trantor.app bundle");
  }
  // An older installed app can still be diagnosed. Never attribute it to the checkout's HEAD.
  const sha = validSha(TrantorGitSHA) ? TrantorGitSHA : null;
  const binarySha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  return { version, sha, binarySha256 };
}

export function identifyCandidate(path) {
  const info = join(dirname(dirname(path)), "Info.plist");
  const raw = execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", info], { encoding: "utf8" });
  return candidateInfo(path, JSON.parse(raw));
}

function publish(path, report) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  renameSync(temp, path);
}

export async function runReported({ app, exercise, identify = identifyCandidate, output = reportPath(process.cwd()) }) {
  const path = resolve(app);
  const binary = path.endsWith(".app") ? join(path, "Contents/MacOS/Trantor") : path;
  const checks = Object.fromEntries(CHECKS.map(name => [name, { status: "fail", reason: "not run" }]));
  const report = { schema: 1, startedAt: Date.now(), completedAt: null, version: null, sha: null, checks };
  // An interrupted replacement must invalidate an earlier green report, even during setup.
  publish(output, report);
  try {
    Object.assign(report, identify(binary));
    await exercise(binary, (name, result) => {
      checks[name] = result;
      publish(output, report);
    });
    const after = identify(binary);
    if (after.binarySha256 !== report.binarySha256 || after.version !== report.version || after.sha !== report.sha) {
      throw new Error("Candidate changed during the drill");
    }
    if (!report.sha) throw new Error("Missing TrantorGitSHA in Info.plist. Build a stamped candidate with candidate:mac");
    report.completedAt = Date.now();
  } catch (error) {
    report.error = error.message;
  }
  publish(output, report);
  return report;
}
