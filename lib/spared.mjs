// #17965: what a turn starts on purpose and may leave running. One rule, read by the turn end
// (lib/process-tree.mjs) and by the guardian (lib/guardian/rules.mjs), so neither stops what the other left.

/** The env variable that names the turn's own run mark. */
export const TURN_VAR = "TRANTOR_TURN_MARK";

// Machine services that are meant to outlive whatever first started them. The docker client is not one.
const SERVICES = new Set(["colima", "limactl", "lima", "dockerd", "com.docker.backend", "qemu-system-aarch64",
  "vfkit", "ssh-agent", "gpg-agent", "ollama", "tailscaled", "herdr"]);
// Database servers: left running for the turn that started one, and shown in the guardian's status.
const DATABASES = new Set(["postgres", "redis-server", "mysqld", "mongod"]);
// Trantor's own helpers, which a hook or a runner detaches on purpose.
export const HELPERS = new Set(["crew-runner.mjs", "helper-runner.mjs", "helper-watch.mjs", "orchestrate.mjs", "duty.mjs",
  "duty-nudge-watch.mjs", "wake-nudge.mjs", "resource-guardian.mjs", "balances-agent.mjs", "hub.mjs", "seats.mjs",
  "herdr-agent.mjs", "handoff-now.mjs", "close-after-handoff.mjs", "summarize.mjs", "focus-title.mjs"]);

/** "service", "database", "helper" or "": what a process is, from the first words of its command. */
export function sparedKind(words) {
  // Postgres names its workers "postgres: checkpointer".
  const names = words.slice(0, 3).map(word => String(word || "").split("/").at(-1).replace(/:$/, ""));
  if (SERVICES.has(names[0])) return "service";
  if (DATABASES.has(names[0])) return "database";
  return names.some(name => HELPERS.has(name)) ? "helper" : "";
}

/** Whether such a process stays. marks are its run marks, turn the mark of the turn's own run: the same
 *  program started by a test run inside the turn carries a further mark and does not stay. A database
 *  needs the turn's mark in plain sight, because one without it cannot be told from a test run's. */
export function spares(kind, marks, turn) {
  if (!kind) return false;
  if (!marks.length) return kind !== "database";
  return marks.at(-1) === turn;
}
