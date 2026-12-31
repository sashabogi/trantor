#!/usr/bin/env node
// #14678 D25, client side: preflight attaches required probes by claimed path even when card.features
// omits the feature, refuses an unmapped path without an owner rationale, asks for a replan when the
// registry changed, and renders open regressions before capacity in the one brief every surface shares.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parseRegistry, registryHash } from "../../lib/canary/registry.mjs";
import { preflight, sessionBrief, wireFeatures } from "../../lib/dispatcher/preflight.mjs";

let passed = 0;
const ok = (condition, name) => { assert.ok(condition, name); passed++; console.log(`  ✓ ${name}`); };

const REGISTRY = `# Features

## Registry

| ID | Feature | Reads | Origin | Files | Probe | Host | Required-for-acceptance |
|---|---|---|---|---|---|---|---|
| \`wake\` | Seat wake | the runner | #1 | \`bin/crew-runner.mjs\` | \`wake\` | mac | yes |
| \`capacity\` | Capacity view | GET /capacity | #2 | \`bin/capacity.mjs\`, \`lib/capacity.mjs\` | \`capacity\` | any | yes |
| \`docs\` | Docs page | docs/ | #3 | \`docs/\` | \`docs\` | any | no |
| \`legacy\` | Old row | something | #4 |
`;
const rows = parseRegistry(REGISTRY);
const HASH = registryHash(rows);
const card = (id, keys, extra = {}) => ({ project: "p", card: id, revision: 1, kind: "cli", difficulty: "easy", subsystem: "s", size: "s", deps: [],
  resources: keys.map(([kind, key]) => ({ repoId: "repo", kind, key, mode: "write" })), needs: [], features: [], effectClass: "workspace",
  artifactKind: "commit", drillSpecId: "d", featureRegistryHash: HASH, drill: "x", readySinceMs: 1, pin: null, ...extra });

console.log("# dispatcher feature wiring at preflight (D25)");

const [byPath] = wireFeatures({ cards: [card(1, [["file", "bin/capacity.mjs"]])], rows });
ok(byPath.ok && byPath.features.includes("capacity") && byPath.attachedByPath.includes("capacity"), "a feature-mapped file attaches its feature even though card.features omits it");
ok(byPath.probeIds.length === 1 && byPath.probeIds[0] === "capacity", "the required probe for that feature is attached");

const [tree] = wireFeatures({ cards: [card(2, [["tree", "bin"]])], rows });
ok(tree.features.includes("wake") && tree.features.includes("capacity") && tree.hosts.wake === "mac", "a tree claim attaches every feature under it, with the probe host");

const [optional] = wireFeatures({ cards: [card(3, [["file", "docs/intro.md"]])], rows });
ok(optional.ok && optional.features.includes("docs") && optional.probeIds.length === 0, "a feature not required for acceptance attaches no required probe");

const [unmapped] = wireFeatures({ cards: [card(4, [["file", "lib/elsewhere.mjs"], ["port", "4477"]])], rows });
ok(!unmapped.ok && unmapped.unmapped.includes("lib/elsewhere.mjs") && /no-feature-impact rationale/.test(unmapped.problems[0]), "an unmapped path without an owner rationale fails preflight");
ok(!unmapped.unmapped.includes("4477"), "non-path claims (ports) are not treated as files");

const [waived] = wireFeatures({ cards: [card(4, [["file", "lib/elsewhere.mjs"]])], rows, rationales: { 4: { approvedBy: "owner", reason: "tooling only" } } });
ok(waived.ok, "an owner-approved no-feature-impact rationale clears the unmapped path");

const [unknown] = wireFeatures({ cards: [card(5, [["file", "bin/capacity.mjs"]], { features: ["ghost"] })], rows });
ok(!unknown.ok && unknown.problems.some((p) => /unknown feature/.test(p)), "card.features naming an unknown feature fails preflight");

const [stale] = wireFeatures({ cards: [card(6, [["file", "bin/capacity.mjs"]], { featureRegistryHash: "sha-of-yesterday" })], rows });
ok(!stale.ok && stale.problems.some((p) => /replan and reverify/.test(p)), "a card planned against an older registry asks for a replan");

// ---- the brief: open regressions first, then capacity, then per-card wiring ----
const scratch = new URL("../../.agent-bus-out/", import.meta.url);
mkdirSync(scratch, { recursive: true });
const bus = mkdtempSync(join(scratch.pathname, "trantor-wiring-"));
process.on("exit", () => rmSync(bus, { recursive: true, force: true }));
mkdirSync(join(bus, "canary"), { recursive: true });
const NOW = 1_800_000_000_000;
writeFileSync(join(bus, "canary", "episodes.json"), JSON.stringify({
  wake: { feature: "Seat wake", since: NOW - 7200e3, failures: 3, detail: "no wake in 2h" },
  capacity: { feature: "Capacity view", since: NOW - 3600e3, failures: 1, detail: "GET /capacity 500" },
}));
writeFileSync(join(bus, "canary", "last-run.json"), JSON.stringify({ ts: NOW - 600e3, results: [] }));
const calls = [];
const get = async (path) => { calls.push(path); return { ok: true, status: 200, json: { schemaVersion: 1, snapshotId: "s-1", policyVersion: "p-1", degraded: [] } }; };
const out = await preflight({ get, busDir: bus, project: "p", cards: [card(1, [["file", "bin/capacity.mjs"]])], rows, now: () => NOW });
ok(out.lines[0].startsWith("REGRESSION Seat wake") && out.lines[1].startsWith("REGRESSION Capacity view"), "open regressions come first, oldest failure first");
ok(out.lines[2].startsWith("CAPACITY snapshot s-1") && out.lines[3].startsWith("FEATURES #1: capacity"), "capacity follows the regressions, then the card's features");
ok(calls[0] === "/capacity?version=1&project=p", "preflight asks for the versioned planning view");

const brief = sessionBrief({ busDir: bus, now: NOW });
ok(brief.startsWith("REGRESSION Seat wake") && brief.includes("trantor dispatch preflight"), "the session brief also leads with regressions, then the dispatch rule");

writeFileSync(join(bus, "canary", "last-run.json"), JSON.stringify({ ts: NOW - 40 * 3600e3, results: [] }));
writeFileSync(join(bus, "canary", "episodes.json"), "{}");
ok(!/INCIDENT feature canary/.test(sessionBrief({ busDir: bus, now: NOW })), "canary scheduling noise stays out of the session brief");

const down = await preflight({ get: async () => ({ ok: false, status: 0, reason: "ECONNREFUSED" }), busDir: bus, project: "p", cards: [], rows, now: () => NOW });
ok(down.capacity.localOnly && down.capacity.dispatchToken === null && down.capacity.envelope.snapshotId === "s-1" && down.capacity.sourceAgeMs === 0,
  "with the hub down preflight shows the cached planning view, local-only, with its age and no token");

console.log(`\ntest-feature-wiring: ${passed} passed`);
