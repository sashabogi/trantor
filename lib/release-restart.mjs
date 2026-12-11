// #15783: node loads a daemon's modules once, so after `npm i -g trantor` a long-running service
// (the resource guardian, wake-nudge, the balances collector) kept the code it booted on until
// someone kickstarted it by hand. Crew runners already exec onto the new version; a daemon calls a
// release watch between ticks for the same behaviour, or exits for its supervisor when it cannot.
import { readFileSync } from "node:fs";

const PACKAGE = new URL("../package.json", import.meta.url);

/** The version of the install this module was loaded from; "" when it cannot be read. */
export function installedVersion(packageUrl = PACKAGE) {
  try { return String(JSON.parse(readFileSync(packageUrl, "utf8")).version || ""); }
  catch { return ""; }
}

/** True when `next` is a strictly newer a.b.c[-pre] than `previous`; an unparsable version is never newer. */
export function newerVersion(next, previous) {
  const parse = value => /^(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(value || "");
  const a = parse(next), b = parse(previous);
  if (!a || !b) return false;
  for (let i = 1; i <= 3; i++) if (+a[i] !== +b[i]) return +a[i] > +b[i];
  if (!a[4] || !b[4]) return !!b[4] && !a[4];
  const ap = a[4].split("."), bp = b[4].split(".");
  for (let i = 0; i < Math.max(ap.length, bp.length); i++) {
    if (ap[i] === bp[i]) continue;
    if (ap[i] === undefined || bp[i] === undefined) return bp[i] === undefined;
    const an = /^\d+$/.test(ap[i]), bn = /^\d+$/.test(bp[i]);
    if (an && bn) return +ap[i] > +bp[i];
    if (an !== bn) return bn;
    return ap[i] > bp[i];
  }
  return false;
}

/** A restart is due when a newer version is installed — or when any version at all is readable to a
 *  process that booted before its package.json was (a half-finished install). */
export function releaseDue(installed, boot) {
  if (!installed) return false;
  return boot ? newerVersion(installed, boot) : true;
}

/** launchd names the job it spawned in XPC_SERVICE_NAME (a Terminal shell carries the app's name
 *  instead) and systemd marks every service invocation with INVOCATION_ID. */
export function supervisedByService(label, env = process.env) {
  return env.XPC_SERVICE_NAME === label || Boolean(env.INVOCATION_ID);
}

const execInPlace = (file, args) => process.execve(file, args, process.env);
// SAFETY: older supported Node releases lack in-place exec; such a daemon leaves restarting to its supervisor.
// oxlint-disable-next-line anti-slop/no-runtime-typeof
const inPlaceExec = typeof process.execve === "function" ? execInPlace : null;

/** `check()` between ticks restarts onto a newer installed version, at most once per version. It
 *  returns the version it exec'd onto, "" when this process keeps running. */
export function createReleaseWatch({ label = "trantor daemon", boot = installedVersion(), read = installedVersion,
  env = process.env, exec = inPlaceExec, exit = code => process.exit(code),
  log = () => {} } = {}) {
  const attempted = new Set();
  return () => {
    const version = read();
    if (!releaseDue(version, boot) || attempted.has(version)) return "";
    attempted.add(version);
    log(`${label}: trantor ${version} is installed but this process runs ${boot || "an unreadable version"}; restarting onto it`);
    // In place, the way crew runners do: same pid, same log files, whatever supervises it unaware.
    if (exec) {
      try { exec(process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)]); return version; }
      catch (error) { log(`${label}: restarting onto ${version} failed: ${error.message}`); }
    }
    // No in-place exec, or it failed: a supervised daemon exits for its supervisor to relaunch it;
    // an unsupervised one must not die, so it keeps running and says so.
    if (supervisedByService(label, env)) { exit(0); return ""; }
    log(`${label}: still on ${boot || "an unreadable version"}; restart it by hand with trantor duty up`);
    return "";
  };
}
