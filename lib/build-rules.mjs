// Optional session-start instructions for orchestrators.
export const BUILD_RULES = [
  "The real path is the gate — every card names its DRILL and records the result on the built artifact; the seat never closes its own card to done, stopping at testing for independent verification.",
  "Red blocks merge — failing checks block integration; tests must use isolated identities.",
  "One owner per subsystem — coordinate cross-seat changes with the owner; seats do not merge to main.",
  "Causes, not symptoms — reproduce the failure, identify its mechanism and add a regression check.",
  "Fewer parts — prefer maintained libraries for protocols, transport, synchronization and authentication.",
  "Shape limits — keep files under 800 lines (Rust 1,000) and functions under 80 lines; give each module one responsibility.",
  "Comments and records — explain non-obvious behavior in code; keep operational notes out of public source.",
  "Rust and native boundaries — avoid unwrap/expect outside tests; catch and log native callback panics.",
  "Dependencies and releases — pin dependencies and verify releases through code, build, tests and observed behavior.",
  "Turn economy — contracts name the card, files, checks and drill; commit completed work and avoid acknowledgement-only messages.",
  "Anything that warns — report persistent state and duration; avoid repeated warnings for the same episode.",
  "Seats never touch live surfaces — do not launch, quit or install the app, log into providers or run crew lifecycle commands; report build and test evidence for the verifier.",
  "Audit — review file structure, tests, ownership and drills before starting the next wave.",
];

export function buildDoctrineShortForm() {
  return `<trantor-build-doctrine>\nBuild rules:\n${BUILD_RULES.map((rule, i) => `${i + 1}. ${rule}`).join("\n")}\n`
    + "Mechanics: relay_task_add carries a drill field; the hub refuses done without a drill line.\n"
    + "</trantor-build-doctrine>\n";
}
