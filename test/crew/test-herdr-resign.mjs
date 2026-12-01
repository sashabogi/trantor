// #14579: herdr re-signing is ONE idempotent ensureHerdrSigned — install and `doctor --fix`
// re-sign any non-trusted binary, `trantor open` (cheap check, ad-hoc only, never blocks)
// re-checks before hosting a pane, and com.trantor.herdr + TeamIdentifier is left alone: that
// is what macOS TCC keeps matching across herdr self-updates. codesign/security stubbed on PATH.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { HERDR_SIGN_IDENTIFIER, developerIdIdentity, ensureHerdrSigned, herdrSigningState, probeHerdrSigning, resignHerdrBinary } from "../../lib/herdr-signing.mjs";
import { ensureHerdrSignedForOpen } from "../../bin/crew/open.mjs";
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
    elif [ -f "$dir/show-ours-adhoc" ]; then
      echo "Identifier=com.trantor.herdr" >&2
      echo "Signature=adhoc" >&2
    else
      echo "Identifier=com.trantor.herdr" >&2
      echo "TeamIdentifier=TEAM1234" >&2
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

  // 7b. ensureHerdrSigned — the ONE idempotent entry every touchpoint calls: a single cheap
  // codesign read of the LIVE binary first, and nothing at all to do when it already carries the
  // fixed identifier with a TeamIdentifier (herdr self-updates outside Trantor, so the earlier
  // re-sign must be recognized, not redone).
  clearCalls();
  const snap = original();
  const already = ensureHerdrSigned(herdr, { platform: "darwin", tempFile });
  assert.deepEqual(already, { outcome: "already", state: "unknown", detail: "Identifier=com.trantor.herdr, TeamIdentifier=TEAM1234" });
  assert.deepEqual(calls(), [`-dvv ${herdr}`], "the check is exactly one codesign read of the live binary");
  assert.equal(original(), snap, "already-trusted: the binary is untouched");
  setMarker("show-authority");
  assert.deepEqual(ensureHerdrSigned(herdr, { platform: "darwin", tempFile }).outcome, "already");
  dropMarker("show-authority");

  // stock ad-hoc herdr → re-signed through the safe path, pre-state reported
  setMarker("show-adhoc");
  clearCalls();
  const reEnsured = ensureHerdrSigned(herdr, { platform: "darwin", tempFile });
  assert.equal(reEnsured.outcome, "resigned");
  assert.equal(reEnsured.was, "adhoc");
  assert.ok(readFileSync(herdr, "utf8").includes(`SIGNED-BY ${SHA1}`), "the re-signed copy took over the real path");
  assert.ok(!existsSync(tempFile), "no temp file is left behind after the rename");

  // onlyAdhoc (the `trantor open` mode): an ad-hoc binary still re-signs
  assert.equal(ensureHerdrSigned(herdr, { platform: "darwin", tempFile, onlyAdhoc: true }).outcome, "resigned");
  dropMarker("show-adhoc");

  // onlyAdhoc leaves every OTHER non-trusted state untouched — an open never grows opinions
  setMarker("fail-dvv");
  clearCalls();
  const quietSnap = original();
  const left = ensureHerdrSigned(herdr, { platform: "darwin", tempFile, onlyAdhoc: true });
  assert.deepEqual(left, { outcome: "untouched", state: "unsigned", detail: "code object is not signed at all" });
  assert.deepEqual(calls(), [`-dvv ${herdr}`], "no signing ran");
  assert.equal(original(), quietSnap, "the unsigned binary was left alone in open mode");

  // default mode (install / doctor --fix) DOES re-sign an unsigned binary
  clearCalls();
  const unsignedFixed = ensureHerdrSigned(herdr, { platform: "darwin", tempFile });
  assert.equal(unsignedFixed.outcome, "resigned");
  assert.equal(unsignedFixed.was, "unsigned");
  dropMarker("fail-dvv");

  // our identifier but ad-hoc (no TeamIdentifier) is NOT trusted — re-signed
  setMarker("show-ours-adhoc");
  const oursSnap = original();
  const ours = ensureHerdrSigned(herdr, { platform: "darwin", tempFile });
  assert.equal(ours.outcome, "resigned");
  assert.equal(ours.was, "adhoc");
  assert.notEqual(original(), oursSnap, "the copy-verify-rename path ran");
  dropMarker("show-ours-adhoc");

  // no identity to sign with → failure, original untouched (both modes)
  setMarker("show-adhoc");
  const noIdSnap = original();
  const noId = ensureHerdrSigned(herdr, { platform: "darwin", security: join(stubDir, "security-no-id"), tempFile });
  assert.equal(noId.outcome, "failed");
  assert.match(noId.reason, /no Developer ID Application identity/);
  assert.equal(original(), noIdSnap, "the original binary is untouched");
  assert.equal(ensureHerdrSigned(herdr, { platform: "darwin", security: join(stubDir, "security-no-id"), tempFile, onlyAdhoc: true }).outcome, "failed");
  assert.equal(original(), noIdSnap, "the original binary is untouched in open mode too");
  dropMarker("show-adhoc");

  // platform and absent guards
  assert.deepEqual(ensureHerdrSigned(herdr, { platform: "linux", tempFile }), { outcome: "skipped", reason: "not macOS" });
  assert.deepEqual(ensureHerdrSigned("", { platform: "darwin" }), { outcome: "absent", reason: "herdr is not installed" });

  // 7c. the `trantor open` wrapper: cheap check, ad-hoc only, never blocks the open, at most
  // one line — and dry runs / non-mac hosts never even start the check.
  const lines = [];
  const collect = (line) => lines.push(line);
  let seen = null;
  const untouched = ensureHerdrSignedForOpen({ platform: "darwin", bin: "/x/herdr", ensure: (bin, opts) => { seen = { bin, opts }; return { outcome: "untouched", state: "unsigned", detail: "x" }; }, log: collect });
  assert.deepEqual(seen, { bin: "/x/herdr", opts: { onlyAdhoc: true, platform: "darwin" } }, "open asks for the ad-hoc-only mode");
  assert.equal(untouched.outcome, "untouched");
  assert.deepEqual(lines, [], "untouched prints nothing");
  seen = null;
  assert.deepEqual(ensureHerdrSignedForOpen({ dry: true, platform: "darwin", bin: "/x/herdr", ensure: (bin, opts) => { seen = { bin, opts }; return { outcome: "resigned" }; }, log: collect }), { outcome: "skipped" });
  assert.deepEqual(ensureHerdrSignedForOpen({ platform: "linux", bin: "/x/herdr", ensure: (bin, opts) => { seen = { bin, opts }; return { outcome: "resigned" }; }, log: collect }), { outcome: "skipped" });
  assert.equal(seen, null, "dry and non-mac hosts never even start the check");

  lines.length = 0;
  ensureHerdrSignedForOpen({ platform: "darwin", bin: "/x/herdr", ensure: () => ({ outcome: "resigned", identity: "Developer ID Application: Example Corp (TEAM1234)" }), log: collect });
  assert.deepEqual(lines, [`— herdr re-signed as ${HERDR_SIGN_IDENTIFIER} with Developer ID Application: Example Corp (TEAM1234) — Screen Recording survives herdr updates —`]);

  lines.length = 0;
  ensureHerdrSignedForOpen({ platform: "darwin", bin: "/x/herdr", ensure: () => ({ outcome: "failed", reason: "codesign failed: x" }), log: collect });
  assert.equal(lines.length, 1, "a failed re-sign costs exactly one warning line");
  assert.match(lines[0], /warning: herdr is ad-hoc signed and was not re-signed — Screen Recording breaks on the next herdr update — codesign failed: x$/);
  lines.length = 0;
  ensureHerdrSignedForOpen({ platform: "darwin", bin: "/x/herdr", ensure: () => { throw new Error("boom"); }, log: collect });
  assert.equal(lines.length, 1, "a throwing check still never blocks the open");
  assert.match(lines[0], /warning: herdr is ad-hoc signed .*boom$/);
  for (const outcome of ["already", "absent", "skipped"]) {
    lines.length = 0;
    ensureHerdrSignedForOpen({ platform: "darwin", bin: "/x/herdr", ensure: () => ({ outcome }), log: collect });
    assert.deepEqual(lines, [], `${outcome} prints nothing`);
  }

  // the real ensure runs end-to-end under the stubs from the open wrapper: ad-hoc → re-signed + one line
  lines.length = 0;
  setMarker("show-adhoc");
  const openReal = ensureHerdrSignedForOpen({ platform: "darwin", bin: herdr, log: collect });
  dropMarker("show-adhoc");
  assert.equal(openReal.outcome, "resigned");
  assert.equal(lines.length, 1);
  assert.match(lines[0], new RegExp(`— herdr re-signed as ${HERDR_SIGN_IDENTIFIER.replaceAll(".", "\\.")} .* Screen Recording survives`));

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
  if (process.platform === "darwin") {
    // On a Mac the probe reads a real binary: only check the row exists, and never run --fix here,
    // which would re-sign whatever herdr is on PATH during a test run.
    // A Mac may have no herdr on doctor's PATH (a CI runner), so the row is optional; when present it names a state.
    if (signingRow) assert.match(signingRow.message, /herdr signing|Developer-ID|ad-hoc|unsigned|unknown/i, `signing row is readable: ${signingRow.message}`);
  } else {
    assert.ok(!signingRow || signingRow.message.includes("skipped (not macOS)"), `on this platform the signing row says skipped: ${JSON.stringify(signingRow)}`);
    // --fix changes nothing where the probe skips, and must not corrupt the report
    const doctorFixRun = spawnSync(process.execPath, [join(ROOT, "bin", "doctor.mjs"), "--json", "--fix"], { encoding: "utf8", env: { ...process.env, HOME: root }, timeout: 120_000 });
    assert.ok(doctorFixRun.stdout.trim().startsWith("{"), `doctor --json --fix produced a report: ${String(doctorFixRun.stderr).slice(0, 200)}`);
    const fixReport = JSON.parse(doctorFixRun.stdout);
    assert.ok(fixReport.sections.includes("herdr"), "doctor --fix still reports the herdr section");
  }
  // the open entrypoint imports cleanly end-to-end (the check itself is platform-guarded)
  const openRun = spawnSync(process.execPath, [join(ROOT, "bin", "crew.mjs"), "open", "--help"], { encoding: "utf8", env: { ...process.env, HOME: root }, timeout: 60_000 });
  assert.equal(openRun.status, 0, openRun.stderr);
  assert.match(openRun.stdout, /usage: trantor open/);
} finally {
  process.env.PATH = realPath;
  rmSync(root, { recursive: true, force: true });
}
console.log("test-herdr-resign: all checks passed");
