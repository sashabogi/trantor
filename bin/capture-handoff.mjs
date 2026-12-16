#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { checkoutFor, localProjectNames, resolveHub } from "../lib/project.mjs";
import { registeredOrchestrator } from "../lib/orchestrator-target.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";
import { humanCandidates, load, resolveProjectSigner } from "../lib/identity.mjs";
import { readBundle } from "../lib/capture/bundle.mjs";
import { handoff } from "../lib/capture/handoff.mjs";
import { captureStatus } from "../lib/capture/status.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const positional = args.filter(arg => !arg.startsWith("--"));
const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const projects = () => localProjectNames().map(id => ({ id, checkout: checkoutFor(id) })).filter(project => project.checkout);
const usage = "Usage: trantor capture-handoff <project> <bundle-path> --json | --status <bundle-path> --json | --list --json | --version --json";
let output;
try {
  const unknown = args.find(arg => arg.startsWith("--") && !["--json", "--version", "--list", "--status"].includes(arg));
  if (unknown) throw new Error(`Unknown option ${unknown}`);
  if (args.includes("--status")) {
    if (positional.length !== 1 || args.includes("--version") || args.includes("--list")) throw new Error(usage);
    // The operator's own key first: it reads every project they handed off to, where a crew
    // seat's key is scoped to its own project and the hub answers 403 for the rest.
    const signers = [...humanCandidates().map(name => load(name)).filter(Boolean).map(identity => ({ identity, name: identity.name })),
      ...(process.env.RELAY_SESSION ? [{ identity: null, name: process.env.RELAY_SESSION }] : [])];
    if (!signers.length) throw new Error("No identity to sign the hub read with; enroll a human key or set RELAY_SESSION");
    let hub = "";
    const request = async path => {
      const project = new URLSearchParams(path.slice(path.indexOf("?") + 1)).get("project");
      hub ||= resolveHub(project ?? undefined).replace(/\/+$/, "");
      let refusal = "";
      while (signers.length) {
        const response = await sfetchJson(`${hub}${path}`, { method: "GET", ...signers[0], signal: AbortSignal.timeout(15000) });
        const body = await response.json().catch(() => ({}));
        if (response.status !== 401 && response.status !== 403) {
          if (!response.ok && response.status !== 404) throw new Error(body.error || `Hub HTTP ${response.status}`);
          return { status: response.status, body };
        }
        refusal = `${signers[0].name}: ${response.status} ${body.error || ""}`.trim();
        signers.shift();
      }
      throw new Error(`Hub refused the read (${refusal})`);
    };
    output = await captureStatus({ bundle: realpathSync(positional[0]), request });
  }
  else if (args.includes("--version") && !args.includes("--list") && positional.length === 0) output = { version, bundle_schemas: [1], ticket_schemas: [1] };
  else if (args.includes("--list") && !args.includes("--version") && positional.length === 0) output = projects();
  else {
    if (positional.length !== 2 || args.includes("--version") || args.includes("--list")) throw new Error(usage);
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
