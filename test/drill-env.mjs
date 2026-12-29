import "./isolate-bus.mjs";
import { join } from "node:path";
// Shared drill env (#6108): a gate runner or crew seat lives in a herdr pane and exports exactly
// the identity vars the resolvers read FIRST. Any drill spawn that passes process.env through
// inherits the RUNNER's identity, so results depend on who ran the suite — drillEnv() deletes the
// identity vars and applies only the caller's deliberate overrides (pattern from #6074).
export const DRILL_IDENTITY_VARS = [
  "HERDR_ENV", "HERDR_PANE_ID", "TRANTOR_ORCH", "TRANTOR_SEAT",
  // The live herdr binding is identity too (#13922): a spawn inheriting the RUNNER's
  // HERDR_SOCKET_PATH resolves the REAL server even under a temp HOME — one workspace close from
  // a suite child killed every remotehost seat pane. The workspace/tab ids name the same home.
  "HERDR_SOCKET_PATH", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID",
  "RELAY_PROJECT", "TRANTOR_PROJECT", "RELAY_SESSION", "RELAY_AGENT",
  // The hub binding is identity too (#7893): a spawn inheriting the RUNNER's RELAY_URL resolves
  // "via env" and can never exercise pin/path resolution.
  "RELAY_URL", "CREW_PERSONA", "CREW_AGENT", "RUNNER_SESSION",
  // A mode flag scrubbed for the same reason: a seat under Trantor State exports it and drills
  // inheriting it armed state mode in every spawned runner (#7759).
  "TRANTOR_STATE_ASSEMBLE", "TRANTOR_ORCHESTRATION_FILE",
  // #14897: interactive hook fixtures must not inherit a runner's focus-card opt-out.
  "TRANTOR_NO_FOCUS",
  // The handoff/baton spawn opt-outs ride a live seat's env with the SAME value the runner stamps
  // on its own launch, so a launch looks like it set nothing and the env-pin drills lose the keys.
  "TRANTOR_NO_HANDOFF_SPAWN", "TRANTOR_NO_BATON_SPAWN",
  // #14847: the A/B arm flags, same reason — a lean seat running the suite would hand every spawned
  // runner the lean contract and fail the drills that pin the full RULES text.
  "TRANTOR_LEAN_CONTRACT", "TRANTOR_SEAT_TIMEOUTS",
  // The seat-instance boot stamp is identity too (#13923): a drill spawning a runner or MCP server
  // from inside a live seat would otherwise inherit that seat's start and fence assignments
  // against a stamp that is not the drill's own.
  "TRANTOR_SEAT_BOOT_TS",
  // The session KIND is identity too (#11577): a gate runner inside `claude -p` exports
  // CLAUDE_CODE_ENTRYPOINT=sdk-cli, and a drill inheriting it would see every sessionstart spawn
  // refuse to claim. Tests that exercise the print guard set it as a deliberate override.
  "CLAUDE_CODE_ENTRYPOINT",
  // The seat signal guard is identity too (#14214): a drill run from inside a live seat inherits
  // the seat's BASH_ENV/ZDOTDIR guard ("enable -n kill" + PATH shims), so the drill's own bash
  // resolves kill to the GUARD instead of the builtin — the turn-box suite failed under any seat
  // for this reason. A drill that wants a guard installs its own via seatSignalPrefix.
  "BASH_ENV", "ZDOTDIR", "TRANTOR_SIGNAL_ROOT",
  // The secret store backend is the operator's choice, never a drill's inheritance (#6393).
  "TRANTOR_SECRETS_BACKEND", "TRANTOR_SECRETS_KEYCHAIN",
];

// Child env for a drill spawn: host env minus identity, plus the caller's deliberate overrides.
export function drillEnv(overrides = {}) {
  const env = { ...process.env };
  for (const k of DRILL_IDENTITY_VARS) delete env[k];
  if (overrides.HOME && !overrides.AGENT_BUS_DIR) env.AGENT_BUS_DIR = join(overrides.HOME, ".agent-bus");
  return Object.assign(env, overrides);
}

// Pin the DRILL'S OWN process before in-process lib calls (unit assertions that would otherwise
// read the runner's RELAY_PROJECT out of process.env).
export function scrubIdentityEnv() {
  for (const k of DRILL_IDENTITY_VARS) delete process.env[k];
}

// #14850: a drill that spawns a long-lived child (a real crew runner) must reap it however the
// drill ends. Killing it only on the success path leaked tt-ask-NlTc5C: the drill died mid-run and
// its runner long-polled a dead hub for 19h, showing on the Dashboard as an active project.
// Covers a normal exit, an uncaught throw and SIGINT/SIGTERM; a SIGKILLed drill cannot run code.
export function reapOnExit(child) {
  const reap = () => { if (child.exitCode === null && child.signalCode === null) { try { child.kill("SIGKILL"); } catch {} } };
  process.on("exit", reap);
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => { reap(); process.exit(128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 })[signal]); });
  return child;
}
