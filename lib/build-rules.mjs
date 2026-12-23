// Optional session-start instructions for orchestrators.
export const BUILD_RULES = [
  "The real path is the gate: every card names its DRILL and records the result on the built artifact. The seat never closes its own card; it stops at testing for independent verification.",
  "Red blocks merge: failing checks block integration, and tests use isolated identities.",
  "One owner per subsystem: agree cross-seat changes with the owner. Seats never merge to main.",
  "Fix causes: reproduce the failure, find its mechanism and add a regression check.",
  "Prefer maintained libraries for protocols, transport, synchronization and authentication.",
  "Files under 800 lines (Rust 1,000), functions under 80, one responsibility per module.",
  "Comments explain what the code can't; keep operational notes out of public source.",
  "Rust: no unwrap/expect outside tests; catch and log native callback panics.",
  "Pin dependencies; release only on code, build, tests and observed behavior.",
  "A warning reports lasting state and its duration, once per episode.",
  "Seats never touch live surfaces: they don't launch, quit or install the app, log into providers or run crew lifecycle commands.",
  "Before the next wave, review file structure, tests, ownership and drills.",
];

export function buildDoctrineShortForm() {
  return `<trantor-build-doctrine>\nBuild rules:\n${BUILD_RULES.map((rule, i) => `${i + 1}. ${rule}`).join("\n")}\n`
    + "</trantor-build-doctrine>\n";
}
