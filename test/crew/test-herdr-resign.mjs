// #14579: `trantor herdr install` re-signs herdr with the operator's Developer ID under the
// fixed identifier com.trantor.herdr, so the macOS Screen Recording grant survives herdr updates.
// codesign/security are stubbed on PATH; the real module code runs unchanged.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HERDR_SIGN_IDENTIFIER, developerIdIdentity, herdrSigningState, probeHerdrSigning, resignHerdrBinary } from "../../lib/herdr-signing.mjs";
import { herdrBin } from "../../bin/herdr-agent.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const SHA1 = "0123456789ABCDEF0123456789ABCDEF01234567";
const root = mkdtempSync(join(tmpdir(), "herdr-resign-"));
const binDir = join(root, "bin");
const stubDir = join(root, "stubs");
mkdirSync(binDir);
mkdirSync(stubDir);

const herdr = join(binDir, "herdr");
const tempFile = join(binDir, ".herdr-resign-test");
const callsLog = join(stubDir, "calls.log");
const marker = (name) => join(stubDir, name);
const shell = (path, body) => { writeFileSync(path, body); chmodSync(path, 0o755); };

// A fake herdr: runnable (the smoke test executes it), and it records --version invocations.
shell(herdr, `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "herdr 1.2.3-stub"
  echo "smoke" >> "$(dirname "$0")/herdr-runs.log"
fi
exit 0
`);

shell(join(stubDir, "security"), `#!/bin/sh
echo '  1) ${SHA1} "Developer ID Application: Example Corp (TEAM1234)"'
echo '  2) FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF "Developer ID Installer: Example Corp (TEAM1234)"'
exit 0
`);

shell(join(stubDir, "security-no-id"), `#!/bin/sh
echo '  1) EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE "Apple Development: dev@example.com (TEAM1234)"'
exit 0
`);

shell(join(stubDir, "security-fail"), `#!/bin/sh
echo 'security: SecKeychainSearchCopyNext: operation cancelled' >&2
exit 1
`);

// The codesign stub logs every call (so tests can prove the LIVE binary is never an argument),
// simulates signing by stamping the file, and flips to failure modes via marker files.
shell(join(stubDir, "codesign"), `#!/bin/sh
dir="$(cd "$(dirname "$0")" && pwd)"
printf '%s\\n' "$*" >> "$dir/calls.log"
case "$1" in
  --force)
    [ -f "$dir/fail-sign" ] && { echo 'errSecInternalComponent' >&2; exit 1; }
    printf 'SIGNED-BY %s\\n' "$3" >> "$7"
    exit 0 ;;
  --verify)
    [ -f "$dir/fail-verify" ] && { echo 'code object is not signed at all' >&2; exit 1; }
    exit 0 ;;
  -dvv)
    [ -f "$dir/fail-dvv" ] && { echo 'code object is not signed at all' >&2; exit 1; }
    echo "Executable=$2" >&2
    if [ -f "$dir/show-adhoc" ]; then
      echo "Identifier=herdr-3f9a2c" >&2
      echo "Signature=adhoc" >&2
    else
      echo "Identifier=com.trantor.herdr" >&2
    fi
    [ -f "$dir/show-authority" ] && echo "Authority=Developer ID Application: Example Corp (TEAM1234)" >&2
    exit 0 ;;
esac
exit 0
`);

const calls = () => { try { return readFileSync(callsLog, "utf8").split("\n").filter(Boolean); } catch { return []; } };
const clearCalls = () => { try { truncateSync(callsLog, 0); } catch { /* nothing logged yet */ } };
const original = () => readFileSync(herdr, "utf8");
const setMarker = (name) => writeFileSync(marker(name), "");
const dropMarker = (name) => { try { unlinkSync(marker(name)); } catch { /* not set */ } };

const realPath = process.env.PATH;
process.env.PATH = `${stubDir}${realPath ? `:${realPath}` : ""}`;
try {
  // 1. success: sign -> verify -> smoke -> atomic rename, and codesign only ever sees the COPY
  const resigned = resignHerdrBinary(herdr, { platform: "darwin", tempFile });
  assert.equal(resigned.outcome, "resigned");
  assert.equal(resigned.sha1, SHA1);
  assert.equal(resigned.identity, "Developer ID Application: Example Corp (TEAM1234)");
  assert.ok(readFileSync(herdr, "utf8").includes(`SIGNED-BY ${SHA1}`), "the signed copy took over the real path");
  assert.ok(!existsSync(tempFile), "no temp file is left behind after the rename");
  const logged = calls();
  const signCall = logged.find((c) => c.startsWith(`--force --sign ${SHA1}`));
  const verifyCall = logged.find((c) => c.startsWith("--verify --strict"));
  assert.ok(signCall, `codesign was asked to sign: ${JSON.stringify(logged)}`);
  assert.ok(signCall.includes(`--identifier ${HERDR_SIGN_IDENTIFIER} --timestamp`), "fixed identifier and timestamp");
  assert.ok(logged.every((c) => !c.endsWith(herdr)), "codesign only ever names the COPY, never the live binary");
  assert.ok(!signCall.includes("runtime"), "no hardened runtime is applied");
  assert.ok(logged.every((c) => c.endsWith(tempFile)), "sign and verify both target the temp copy");
  assert.ok(verifyCall, "verify ran");
  assert.ok(readFileSync(join(binDir, "herdr-runs.log"), "utf8").includes("smoke"), "the signed copy ran --version before the rename");

  // 2. no Developer ID identity: nothing runs, nothing changes
  clearCalls();
  const before = original();
  const none = resignHerdrBinary(herdr, { platform: "darwin", security: join(stubDir, "security-no-id"), tempFile });
  assert.equal(none.outcome, "failed");
  assert.match(none.reason, /no Developer ID Application identity/);
  assert.equal(original(), before, "the original binary is untouched");
  assert.deepEqual(calls(), [], "codesign was never invoked");
  assert.ok(!existsSync(tempFile));

  // 3. verify failure: the copy is signed but rejected — original untouched, temp removed
  clearCalls();
  setMarker("fail-verify");
  const verifyFailed = resignHerdrBinary(herdr, { platform: "darwin", tempFile });
  assert.equal(verifyFailed.outcome, "failed");
  assert.match(verifyFailed.reason, /codesign --verify --strict failed: code object is not signed at all/);
  assert.equal(original(), before, "the original binary is untouched");
  assert.ok(!existsSync(tempFile), "the rejected copy was removed");
  dropMarker("fail-verify");

  // 3b. signing failure: same contract
  setMarker("fail-sign");
  const signFailed = resignHerdrBinary(herdr, { platform: "darwin", tempFile });
  assert.equal(signFailed.outcome, "failed");
  assert.match(signFailed.reason, /codesign failed: errSecInternalComponent/);
  assert.equal(original(), before, "the original binary is untouched");
  dropMarker("fail-sign");

  // 4. non-macOS is a hard no-op (both tools swapped for one that fails if ever invoked)
  clearCalls();
  const skipped = resignHerdrBinary(herdr, { platform: "linux", security: join(stubDir, "security-fail"), codesign: join(stubDir, "security-fail"), tempFile });
  assert.deepEqual(skipped, { outcome: "skipped", reason: "not macOS" });
  assert.equal(original(), before, "the original binary is untouched");

  // 5. identity parsing: Application wins over Installer, none and failure are told apart
  assert.deepEqual(developerIdIdentity(), { sha1: SHA1, label: "Developer ID Application: Example Corp (TEAM1234)" });
  assert.equal(developerIdIdentity({ security: join(stubDir, "security-no-id") }), null);
  assert.match(developerIdIdentity({ security: join(stubDir, "security-fail") }).error, /security find-identity -p codesigning failed/);

  // 6. the doctor decision, from codesign -dvv shapes
  assert.deepEqual(herdrSigningState({ ran: true, status: 0, out: "Executable=/x/herdr\nIdentifier=com.trantor.herdr\nAuthority=Developer ID Application: Example Corp (TEAM1234)\nTeamIdentifier=TEAM1234" }), { state: "developer-id", detail: "Developer ID Application: Example Corp (TEAM1234)" });
  assert.deepEqual(herdrSigningState({ ran: true, status: 0, out: "Identifier=herdr-3f9a2c\nSignature=adhoc" }), { state: "adhoc", detail: "herdr-3f9a2c" });
  assert.deepEqual(herdrSigningState({ ran: true, status: 1, out: "code object is not signed at all" }), { state: "unsigned", detail: "code object is not signed at all" });
  assert.deepEqual(herdrSigningState({ ran: false, error: "spawn codesign ENOENT" }), { state: "unknown", detail: "spawn codesign ENOENT" });

  // 7. the probe reads codesign's stderr (where the real tool writes -dvv details) via PATH
  setMarker("show-authority");
  assert.deepEqual(probeHerdrSigning(herdr, { platform: "darwin" }), { state: "developer-id", detail: "Developer ID Application: Example Corp (TEAM1234)" });
  dropMarker("show-authority");
  setMarker("show-adhoc");
  assert.deepEqual(probeHerdrSigning(herdr, { platform: "darwin" }), { state: "adhoc", detail: "herdr-3f9a2c" });
  dropMarker("show-adhoc");
  setMarker("fail-dvv");
  assert.equal(probeHerdrSigning(herdr, { platform: "darwin" }).state, "unsigned");
  dropMarker("fail-dvv");
  assert.deepEqual(probeHerdrSigning(herdr, { platform: "linux" }), { state: "skipped", detail: "not macOS" });
  assert.deepEqual(probeHerdrSigning("", { platform: "darwin" }), { state: "absent", detail: "herdr is not installed" });

  // 8. entrypoint smoke: the login-agent CLI and doctor still run with the new imports wired
  const found = herdrBin();
  assert.ok(!found || found.startsWith("/"), `herdrBin() returns a path or empty: ${found}`);
  const statusRun = spawnSync(process.execPath, [join(ROOT, "bin", "herdr-agent.mjs"), "status"], { encoding: "utf8", env: { ...process.env, HOME: root }, timeout: 30_000 });
  assert.equal(statusRun.status, 0, statusRun.stderr);
  assert.match(statusRun.stdout, /login agent: /);
  const doctorRun = spawnSync(process.execPath, [join(ROOT, "bin", "doctor.mjs"), "--json"], { encoding: "utf8", env: { ...process.env, HOME: root }, timeout: 120_000 });
  assert.ok(doctorRun.stdout.trim().startsWith("{"), `doctor --json produced a report: ${String(doctorRun.stderr).slice(0, 200)}`);
  const report = JSON.parse(doctorRun.stdout);
  assert.ok(report.sections.includes("herdr"), `the herdr section is in the doctor report: ${JSON.stringify(report.sections)}`);
  const signingRow = [...(report.ok || []), ...(report.issues || []), ...(report.notes || [])].find((r) => r.section === "herdr" && /signing|Developer-ID/i.test(r.message));
  assert.ok(!signingRow || signingRow.message.includes("skipped (not macOS)"), `on this platform the signing row says skipped: ${JSON.stringify(signingRow)}`);
} finally {
  process.env.PATH = realPath;
  rmSync(root, { recursive: true, force: true });
}
console.log("test-herdr-resign: all checks passed");
