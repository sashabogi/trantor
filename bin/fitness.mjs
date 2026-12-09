#!/usr/bin/env node
import { signedGet } from "../hooks/lib/api.mjs";
import { aggregateFitness, formatFitness } from "../lib/fitness.mjs";

const args = process.argv.slice(2);
const at = args.indexOf("--project");
const project = at >= 0 ? String(args[at + 1] || "") : "";
const query = `?limit=1000${project ? `&project=${encodeURIComponent(project)}` : ""}`;
const response = await signedGet(`/telemetry/attempts${query}`, { project: project || undefined, timeoutMs: 5000 });
if (!response.ok || !Array.isArray(response.json?.attempts)) {
  console.error(`fitness unavailable: ${response.json?.error || response.reason || `hub ${response.status}`}`);
  process.exit(1);
}
const report = aggregateFitness(response.json.attempts, { unboundVerdicts: response.json.unboundVerdicts });
console.log(args.includes("--json") ? JSON.stringify(report, null, 2) : formatFitness(report));
