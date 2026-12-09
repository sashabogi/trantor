// herdr re-signing on macOS (#14579). herdr ships ad-hoc signed with a hash-derived identifier,
// so every update mints a new code identity and TCC stops matching the Screen Recording grant
// ("Failed to match existing code requirement ... returning denied") while the toggle still shows
// ON. A Developer-ID signature under the FIXED identifier com.trantor.herdr pins it.
import { copyFileSync, existsSync, renameSync, unlinkSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

export const HERDR_SIGN_IDENTIFIER = "com.trantor.herdr";

// Codesigning tools resolve from PATH, never absolute paths, so tests drive them with stubs.
const run = (command, args) => {
  const result = spawnSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return {
    ok: !result.error && result.status === 0,
    status: result.status ?? 1,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error ? String(result.error.message || result.error) : "",
  };
};

const firstLine = (text) => String(text || "").split("\n").map((l) => l.trim()).find(Boolean) || "";

/** First "Developer ID Application" identity from `security find-identity -v -p codesigning`.
 *  Installer identities are refused — they sign pkgs, not runnable apps. null = none listed. */
export function developerIdIdentity({ security = "security", execute = run } = {}) {
  const listed = execute(security, ["find-identity", "-v", "-p", "codesigning"]);
  if (listed.error || listed.status !== 0) {
    return { error: `security find-identity -p codesigning failed: ${firstLine(listed.stderr) || firstLine(listed.stdout) || listed.error || `exit ${listed.status}`}` };
  }
  const line = listed.stdout.split("\n").map((l) => l.trim()).find((l) => l.includes("\"Developer ID Application:"));
  const sha1 = line ? (/[0-9A-Fa-f]{40}/.exec(line)?.[0] || "") : "";
  const label = line ? (/\"Developer ID Application:[^\"]+\"/.exec(line)?.[0] || "").slice(1, -1) : "";
  return sha1 ? { sha1, label: label || "Developer ID Application" } : null;
}

/** Re-sign herdr so TCC grants (Screen Recording) survive herdr updates: sign a COPY in the same
 *  directory, verify it, smoke-test --version, then atomically rename it over the live binary —
 *  never codesign the live file in place. No hardened runtime. macOS only (skipped elsewhere);
 *  any failure leaves the original untouched and names the cause in `reason`. */
export function resignHerdrBinary(bin, { platform = process.platform, security = "security", codesign = "codesign", execute = run, tempFile = "" } = {}) {
  if (platform !== "darwin") return { outcome: "skipped", reason: "not macOS" };
  const identity = developerIdIdentity({ security, execute });
  if (identity?.error) return { outcome: "failed", reason: identity.error };
  if (!identity) return { outcome: "failed", reason: "no Developer ID Application identity in the keychain — herdr stays ad-hoc signed, so Screen Recording breaks on the next herdr update" };
  const tmp = tempFile || join(dirname(bin), `.herdr-resign-${process.pid}`);
  try {
    copyFileSync(bin, tmp);
    const signed = execute(codesign, ["--force", "--sign", identity.sha1, "--identifier", HERDR_SIGN_IDENTIFIER, "--timestamp", tmp]);
    if (!signed.ok) throw new Error(`codesign failed: ${firstLine(signed.stderr) || signed.error || `exit ${signed.status}`}`);
    const verified = execute(codesign, ["--verify", "--strict", tmp]);
    if (!verified.ok) throw new Error(`codesign --verify --strict failed: ${firstLine(verified.stderr) || verified.error || `exit ${verified.status}`}`);
    const smoke = execute(tmp, ["--version"]);
    if (!smoke.ok) throw new Error(`signed copy failed its --version smoke test: ${firstLine(smoke.stderr) || firstLine(smoke.stdout) || smoke.error || `exit ${smoke.status}`}`);
    renameSync(tmp, bin);
  } catch (failure) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best-effort removal of the copy */ }
    return { outcome: "failed", reason: `${failure?.message || failure} — the original binary is untouched` };
  }
  return { outcome: "resigned", identity: identity.label, sha1: identity.sha1 };
}

/** Decide from `codesign -dvv <herdr>` output (pure): a Developer-ID signature carries
 *  Authority=Developer ID Application:...; herdr's stock one is ad-hoc (Signature=adhoc,
 *  hash-derived Identifier); an unsigned object makes codesign exit non-zero outright. */
export function herdrSigningState({ ran, status = 1, out = "", error = "" } = {}) {
  if (!ran) return { state: "unknown", detail: error || "codesign did not run" };
  const lines = String(out).split("\n").map((l) => l.trim());
  const authority = lines.find((l) => l.startsWith("Authority=Developer ID Application:"));
  if (authority) return { state: "developer-id", detail: authority.slice("Authority=".length) };
  if (status !== 0) return { state: "unsigned", detail: lines.find(Boolean) || `codesign -dvv exited ${status}` };
  const identifier = (lines.find((l) => l.startsWith("Identifier=")) || "").slice("Identifier=".length) || "unknown identifier";
  if (lines.some((l) => l.startsWith("Signature=adhoc"))) return { state: "adhoc", detail: identifier };
  return { state: "unknown", detail: `no Developer ID authority and no ad-hoc mark (${identifier})` };
}

/** Read-only probe for `trantor doctor`: is the herdr binary Developer-ID signed? */
export function probeHerdrSigning(bin, { platform = process.platform, codesign = "codesign", execute = run } = {}) {
  if (platform !== "darwin") return { state: "skipped", detail: "not macOS" };
  if (!bin) return { state: "absent", detail: "herdr is not installed" };
  const inspected = execute(codesign, ["-dvv", bin]);
  return herdrSigningState({ ran: !inspected.error, status: inspected.status, out: `${inspected.stdout}\n${inspected.stderr}`, error: inspected.error });
}

// Value of the first `Key=` line in codesign -dvv output, "" when absent.
const lineValue = (out, key) => {
  const line = String(out).split("\n").map((l) => l.trim()).find((l) => l.startsWith(key));
  return line ? line.slice(key.length) : "";
};

/** Idempotent entry point for every Trantor touchpoint (#14579): herdr self-updates outside
 *  Trantor, so each one re-checks before it re-signs — one cheap `codesign -dvv` read of the
 *  LIVE binary, nothing to do when the fixed identifier is there with a TeamIdentifier.
 *  `onlyAdhoc` (the open mode) re-signs ONLY ad-hoc binaries and leaves other states alone. */
export function ensureHerdrSigned(bin, { platform = process.platform, security = "security", codesign = "codesign", execute = run, tempFile = "", onlyAdhoc = false } = {}) {
  if (platform !== "darwin") return { outcome: "skipped", reason: "not macOS" };
  if (!bin) return { outcome: "absent", reason: "herdr is not installed" };
  const inspected = execute(codesign, ["-dvv", bin]);
  const out = `${inspected.stdout}\n${inspected.stderr}`;
  const state = herdrSigningState({ ran: !inspected.error, status: inspected.status, out, error: inspected.error });
  if (lineValue(out, "Identifier=") === HERDR_SIGN_IDENTIFIER && lineValue(out, "TeamIdentifier=")) {
    return { outcome: "already", state: state.state, detail: `Identifier=${HERDR_SIGN_IDENTIFIER}, TeamIdentifier=${lineValue(out, "TeamIdentifier=")}` };
  }
  if (onlyAdhoc && state.state !== "adhoc") return { outcome: "untouched", state: state.state, detail: state.detail };
  const resigned = resignHerdrBinary(bin, { platform, security, codesign, execute, tempFile });
  return { ...resigned, was: state.state };
}
