#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { checkoutFor, localProjectNames, resolveHub } from "../lib/project.mjs";
import { registeredOrchestrator } from "../lib/orchestrator-target.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";
import { resolveProjectSigner } from "../lib/identity.mjs";
import { readBundle } from "../lib/capture/bundle.mjs";
import { handoff } from "../lib/capture/handoff.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const positional = args.filter(arg => !arg.startsWith("--"));
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const projects = () => localProjectNames().map(id => ({ id, checkout: checkoutFor(id) })).filter(project => project.checkout);
let output;
try {
  const unknown = args.find(arg => arg.startsWith("--") && !["--json", "--version", "--list"].includes(arg));
  if (unknown) throw new Error(`Unknown option ${unknown}`);
  if (args.includes("--version") && !args.includes("--list") && positional.length === 0) output = { version, bundle_schemas: [1], ticket_schemas: [1] };
  else if (args.includes("--list") && !args.includes("--version") && positional.length === 0) output = projects();
  else {
    if (positional.length !== 2 || args.includes("--version") || args.includes("--list")) throw new Error("Usage: trantor capture-handoff <project> <bundle-path> --json | --list --json | --version --json");
    const [project, source] = positional;
    const checkout = projects().find(entry => entry.id === project)?.checkout;
    if (!checkout) throw new Error(`No local checkout for project ${project}`);
    readBundle(realpathSync(source));
    const hub = resolveHub(project).replace(/\/+$/, "");
    const identity = process.env.RELAY_SESSION ? null : await resolveProjectSigner(hub, project);
    const sender = identity?.name || process.env.RELAY_SESSION;
    const request = async (path, payload) => {
      const response = await sfetchJson(`${hub}${path}`, { method: payload === undefined ? "GET" : "POST", payload, identity, name: sender, signal: AbortSignal.timeout(15000) });
      const body = await response.json();
      if (!response.ok || body.error) throw new Error(body.error || `Hub HTTP ${response.status}`);
      return body;
    };
    output = await handoff({ project, source, checkout, request, sender,
      recipient: async () => registeredOrchestrator((await request(`/peers?project=${encodeURIComponent(project)}`)).peers, { project }),
    });
    process.exitCode = output.code;
  }
} catch (error) {
  output = { code: 1, cards: [], errors: [error.message] };
  process.exitCode = 1;
}
console.log(json ? JSON.stringify(output) : JSON.stringify(output, null, 2));
